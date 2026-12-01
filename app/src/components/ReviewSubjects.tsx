// Reviews › This week: every subject of the weekly review, heaviest first as the daemon sorts them,
// each with its fix prepared, to apply, decline or postpone (docs/adr/reviews-subjects-and-decisions.md).
// Every decision goes through the daemon, which may refuse it: the card then shows why and stays as
// it was. Only personal instructions are applied together; a permission is applied on its own row.
import type { ReviewDecisionAction, ReviewEvidence, ReviewSubject, ReviewSubjectKind, ReviewsInfo } from "@chauffeur/protocol";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  ClipboardList,
  Clock,
  Copy,
  ExternalLink,
  File,
  FlaskConical,
  GitPullRequestDraft,
  History,
  Layers,
  Play,
  Undo2,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openExternal } from "@/lib/native";
import {
  AGENTS,
  type FixIcon,
  INSTRUCTION_FILES,
  KINDS,
  KIND_ORDER,
  codeFixLine,
  decidedAction,
  decidedLine,
  fixSummary,
  instructionDiff,
  isOpen,
  kindCounts,
  kindOf,
  leftAfterUndo,
  measureNow,
  movedRows,
  permissionLine,
  primaryAction,
  standingDecision,
  stepFocus,
  stepsText,
  trendBadge,
  TREND_MARK,
  weekLabel,
  weekMeasure,
} from "@/lib/reviewSubjects";
import { type SnapshotGate, cleanExcerpt, localDay, localTime, plural, shortDay } from "@/lib/reviews";
import { errorMessage } from "@/lib/rpc";
import { client, toast, useApp } from "@/state/app";
import { Badge, Button, IconButton, Kbd, Modal, Spinner, cx, inputClass } from "./ui";

type OpenSource = (workspaceId: string, chatId: string, sourceSeq?: number) => Promise<void>;
type Filter = "all" | ReviewSubjectKind;
export type ReviewsTab = "week" | "patterns" | "experiments" | "history";

// What the user typed on the cards, the refusals shown and the requests under way outlive the page:
// opening an evidence conversation unmounts it, and an answer may arrive meanwhile. A request still
// under way is not sent twice, and a retry sends its key again, so the daemon records it once. Maps:
// a subject id is any string.
const kept = {
  answers: new Map<string, string>(),
  errors: new Map<string, string>(),
  keys: new Map<string, string>(),
  pending: null as string | null,
  pages: new Set<Page>(),
};
type Page = { render: () => void; adopt: (info: ReviewsInfo) => void };
const keptChanged = () => kept.pages.forEach((page) => page.render());

/** How many observations the evidence panel lists before "Show more". */
const EVIDENCE_PAGE = 12;

// The columns of a row: selection, kind, subject, this week, fix (wide windows only), decide.
const GRID = "grid items-center gap-x-3 grid-cols-[18px_88px_minmax(0,1fr)_96px_128px] @3xl:grid-cols-[18px_96px_minmax(0,1fr)_120px_168px_128px]";

/** Where the refusal of instructions applied together is shown: above their one diff, for those same instructions. */
const bulkKey = (ids: string[]) => `\u0000selected:${[...ids].sort().join(",")}`;

const FIX_ICONS: Record<FixIcon, ReactNode> = {
  file: <File size={12} />,
  pr: <GitPullRequestDraft size={12} />,
  steps: <ClipboardList size={12} />,
  preparing: <Spinner size={12} className="text-working" />,
  alert: <AlertTriangle size={12} className="text-attention" />,
  pending: <Clock size={12} />,
};

interface Props {
  info: ReviewsInfo;
  gate: SnapshotGate;
  onSaved: (ticket: number, info: ReviewsInfo) => void;
  open: OpenSource;
  onTab: (tab: ReviewsTab) => void;
  /** The Sunday's source coverage, said in the evidence panel. */
  coverage: ReactNode;
  /** Whether the keyboard acts on this list: its tab is shown. */
  active: boolean;
  /** Shows a snapshot of `reviews.info` a write answered, sent from a page left meanwhile. */
  adopt: (info: ReviewsInfo) => void;
}

export function ThisWeek({ info, gate, onSaved, open, onTab, coverage, active, adopt }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [, setKeptVersion] = useState(0);
  const page = useRef<Page>({ render: () => setKeptVersion((n) => n + 1), adopt });
  page.current.adopt = adopt;
  useEffect(() => {
    const self = page.current;
    kept.pages.add(self);
    return () => void kept.pages.delete(self);
  }, []);

  // A retry key whose decision the daemon recorded is retired: deciding the same again later is a new decision.
  useEffect(() => {
    const recorded = new Set(info.subjects.flatMap((s) => s.decisions.map((d) => d.id)));
    for (const [request, key] of kept.keys) if (recorded.has(key)) kept.keys.delete(request);
  }, [info.subjects]);
  const busy = kept.pending;
  const [evidenceOf, setEvidenceOf] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const answerFields = useRef(new Map<string, HTMLInputElement>());
  const now = useNow(info.subjects.some((s) => s.code_fix?.state === "preparing"));

  const subjects = info.subjects;
  const openSubjects = useMemo(() => subjects.filter(isOpen), [subjects]);
  const decided = useMemo(() => subjects.filter((s) => !isOpen(s)), [subjects]);
  const counts = kindCounts(openSubjects);
  const shownFilter = filter !== "all" && counts[filter] === 0 ? "all" : filter;
  const shown = shownFilter === "all" ? openSubjects : openSubjects.filter((s) => kindOf(s) === shownFilter);
  const instructions = openSubjects.filter((s) => kindOf(s) === "instruction");
  const chosen = instructions.filter((s) => selected.has(s.id));
  const order = useMemo(() => [...shown, ...decided].map((s) => s.id), [shown, decided]);
  const byId = useMemo(() => new Map(subjects.map((s) => [s.id, s])), [subjects]);
  const instructionIds = instructions.map((s) => s.id).join(",");

  // A selection holds open instructions only: one decided or gone meanwhile is never applied later.
  useEffect(() => {
    const open = new Set(instructionIds.split(","));
    setSelected((all) => ([...all].every((id) => open.has(id)) ? all : new Set([...all].filter((id) => open.has(id)))));
  }, [instructionIds]);

  const setError = useCallback(
    (ids: string[], message: string | null) => {
      for (const id of ids) {
        if (message) kept.errors.set(id, message);
        else kept.errors.delete(id);
      }
      keptChanged();
    },
    [],
  );

  /**
   * Sends one write; the daemon's answer replaces the page, its refusal stays where `errorAt` is
   * shown. The answer typed on `sentNote`'s card is cleared once its decision is recorded.
   */
  const send = useCallback(
    async (
      ids: string[],
      busyKey: string,
      request: (key: string) => Promise<ReviewsInfo>,
      done: string,
      { errorAt = ids, sentNote = null }: { errorAt?: string[]; sentNote?: { id: string; note: string } | null } = {},
    ): Promise<ReviewsInfo | null> => {
      if (gate.mutating || kept.pending) return null;
      const key = kept.keys.get(busyKey) ?? crypto.randomUUID();
      kept.keys.set(busyKey, key);
      kept.pending = busyKey;
      setError(errorAt, null);
      const ticket = gate.beginMutation();
      let settled: ReviewsInfo | null = null;
      try {
        const next = await request(key);
        settled = next;
        onSaved(ticket, next);
        kept.keys.delete(busyKey);
        // Cleared only while it is still what was sent: an edit made meanwhile stays.
        if (sentNote && (kept.answers.get(sentNote.id) ?? "").trim() === sentNote.note) {
          kept.answers.delete(sentNote.id);
        }
        toast(done);
        return next;
      } catch (error) {
        setError(errorAt, errorMessage(error));
        return null;
      } finally {
        // A page shown since this one was left read the subjects before the write: it takes the
        // daemon's answer before its controls are enabled again.
        if (settled) for (const other of kept.pages) if (other !== page.current) other.adopt(settled);
        gate.endMutation();
        kept.pending = null;
        keptChanged();
      }
    },
    [gate, onSaved, setError],
  );

  const decide = useCallback(
    async (ids: string[], action: ReviewDecisionAction, done: string) => {
      const note = ids.length === 1 ? (kept.answers.get(ids[0]!) ?? "").trim() : "";
      const ok = await send(
        ids,
        `${action}:${ids.join(",")}:${note}`,
        (key) => client.call("reviews.decide", { subject_ids: ids, action, note: note || null, idempotency_key: key }),
        done,
        ids.length > 1 ? { errorAt: [bulkKey(ids), ...ids] } : { sentNote: { id: ids[0]!, note } },
      );
      if (ok) setSelected((all) => new Set([...all].filter((id) => !ids.includes(id))));
    },
    [send],
  );

  const act = useCallback(
    (s: ReviewSubject, what: "primary" | "decline" | "later") => {
      if (what === "decline") return void decide([s.id], "decline", `Declined: ${s.title}`);
      if (what === "later") return void decide([s.id], "later", `Back at the next weekly review: ${s.title}`);
      const primary = primaryAction(s);
      if (primary.disabled) return void toast(primary.disabled);
      if (primary.action === "prepare") {
        return void send([s.id], `prepare:${s.id}`, () => client.call("reviews.prepare_fix", { subject_id: s.id }), `Preparing the fix: ${s.title}`);
      }
      void decide([s.id], primary.action, primary.action === "done" ? `Marked done: ${s.title}` : `Applied: ${s.title}`);
    },
    [decide, send],
  );

  const undo = useCallback(
    (s: ReviewSubject) => {
      const decision = standingDecision(s);
      if (!decision) return;
      void send([s.id], `undo:${decision.id}`, () => client.call("reviews.undo", { decision_id: decision.id }), `Undone: ${s.title}`).then((next) => {
        const left = next && leftAfterUndo(next, decision.id);
        if (left) setError([s.id], left);
      });
    },
    [send, setError],
  );

  const toggleSelected = useCallback((id: string) => {
    setSelected((all) => {
      const next = new Set(all);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const focusRow = useCallback((id: string | null) => {
    setFocused(id);
    if (id) rows.current.get(id)?.focus();
  }, []);

  // J/K move, ↵ opens, A applies, D declines, L postpones, R answers, X selects an instruction, Esc
  // folds. Plain letters: no shortcut of the app takes one, and none acts while typing or in a dialog.
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
      if (document.querySelector("[role='dialog'], [aria-modal='true'], [data-popover]")) return;
      const key = event.key.toLowerCase();
      // Only a row on screen is acted on: one a filter hides keeps no decision under the keys.
      const subject = focused && order.includes(focused) ? byId.get(focused) : undefined;
      const handled = () => event.preventDefault();
      if (key === "j" || key === "k") {
        handled();
        focusRow(stepFocus(order, focused && order.includes(focused) ? focused : null, key === "j" ? 1 : -1));
        return;
      }
      if (!subject) return;
      if (key === "escape" && expanded) {
        handled();
        setExpanded(null);
      } else if (key === "enter" && !target?.closest("button, a")) {
        handled();
        setExpanded((id) => (id === subject.id ? null : subject.id));
      } else if (key === "r") {
        handled();
        setExpanded(subject.id);
        window.setTimeout(() => answerFields.current.get(subject.id)?.focus(), 0);
      } else if (key === "x" && isOpen(subject) && kindOf(subject) === "instruction") {
        handled();
        toggleSelected(subject.id);
      } else if (isOpen(subject) || subject.state === "later") {
        if (key === "a") act(subject, "primary");
        else if (key === "d") act(subject, "decline");
        else if (key === "l" && isOpen(subject)) act(subject, "later");
        else return;
        handled();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, focused, order, byId, expanded, act, focusRow, toggleSelected]);

  const evidenceSubject = evidenceOf ? byId.get(evidenceOf) ?? null : null;

  if (!subjects.length && info.running) {
    return (
      <div data-testid="reviews-week-running">
        <Title title="The review is running" subtitle="Subjects appear here once it finishes; nothing asks for you yet." />
        <div className="flex items-center gap-3 rounded-lg border border-line bg-panel px-4 py-3 text-[12.5px]">
          <Spinner size={14} className="text-working" />
          <span>Reading {plural(info.reports.length, "review report")} with the review model.</span>
        </div>
        <Moved info={info} onSubject={setExpanded} />
        <Footer info={info} onTab={onTab} />
      </div>
    );
  }

  const rowProps = (s: ReviewSubject) => ({
    subject: s,
    now,
    focused: focused === s.id,
    expanded: expanded === s.id,
    busy,
    // A refusal of the selected instructions shows once, above their diff, while they stay selected.
    error:
      chosen.some((c) => c.id === s.id) && kept.errors.get(bulkKey(chosen.map((c) => c.id))) === kept.errors.get(s.id)
        ? null
        : kept.errors.get(s.id) ?? null,
    answer: kept.answers.get(s.id) ?? "",
    onAnswer: (text: string) => {
      kept.answers.set(s.id, text);
      keptChanged();
    },
    onToggle: () => setExpanded((id) => (id === s.id ? null : s.id)),
    onFocus: () => setFocused(s.id),
    rowRef: (el: HTMLButtonElement | null) => (el ? rows.current.set(s.id, el) : rows.current.delete(s.id)),
    answerRef: (el: HTMLInputElement | null) => (el ? answerFields.current.set(s.id, el) : answerFields.current.delete(s.id)),
    onAct: (what: "primary" | "decline" | "later") => act(s, what),
    onUndo: () => undo(s),
    onEvidence: () => setEvidenceOf(s.id),
    open,
  });

  return (
    <div data-testid="reviews-week">
      {openSubjects.length ? (
        <>
          <Title
            title={decided.length ? `${openSubjects.length} left to decide` : `${openSubjects.length} to decide this week`}
            subtitle="Sorted by weight: how often it happens × the minutes each time costs you. Code fixes are prepared as draft pull requests by agents the weekly review starts on Sunday at 18:00; nothing is merged without you."
            aside={`${decided.length} of ${subjects.length} decided`}
          />
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5" role="group" aria-label="Show subjects of one kind">
            <Chip on={shownFilter === "all"} onClick={() => setFilter("all")} testId="reviews-filter-all">
              All {openSubjects.length}
            </Chip>
            {KIND_ORDER.filter((k) => counts[k]).map((k) => (
              <Chip key={k} on={shownFilter === k} onClick={() => setFilter(k)} testId={`reviews-filter-${k}`}>
                <Badge tone={KINDS[k].tone}>{KINDS[k].short}</Badge> {counts[k]}
              </Chip>
            ))}
            {instructions.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                onClick={() => setSelected(new Set(instructions.map((s) => s.id)))}
                data-testid="reviews-select-instructions"
              >
                <Check size={12} /> Select the {plural(instructions.length, "personal instruction")}
              </Button>
            )}
          </div>
          {chosen.length > 0 && (
            <Bulk
              chosen={chosen}
              permissions={openSubjects.some((s) => kindOf(s) === "permission")}
              busy={busy === `apply:${chosen.map((s) => s.id).join(",")}:`}
              error={kept.errors.get(bulkKey(chosen.map((s) => s.id))) ?? null}
              onClear={() => setSelected(new Set())}
              onApply={() => void decide(chosen.map((s) => s.id), "apply", `Applied ${plural(chosen.length, "personal instruction")}`)}
            />
          )}
          <div className="@container overflow-hidden rounded-lg border border-line" data-testid="reviews-subjects">
            <ListHead
              all={instructions.length > 0 && chosen.length === instructions.length}
              some={chosen.length > 0}
              disabled={!instructions.length}
              onAll={(on) => setSelected(on ? new Set(instructions.map((s) => s.id)) : new Set())}
            />
            {shown.map((s) => (
              <SubjectRow key={s.id} {...rowProps(s)} checked={selected.has(s.id)} onCheck={() => toggleSelected(s.id)} />
            ))}
          </div>
          <KeysHint />
        </>
      ) : (
        <div className="flex items-start gap-3.5 rounded-lg border border-line bg-panel p-6" data-testid="reviews-nothing">
          <CircleCheck size={18} className="mt-px shrink-0 text-success" />
          <div>
            <h2 className="text-[14.5px] font-medium">Nothing to decide this week</h2>
            <p className="mt-1 max-w-[640px] text-[12.5px] text-muted">
              {info.counted_week
                ? `The weekly review of ${weekLabel(info.counted_week)} proposes nothing left to decide.`
                : "No weekly review has proposed a subject yet."}{" "}
              {info.next_weekly ? `The next one runs ${nextReview(info.next_weekly)}.` : "Weekly reviews run on Sunday at 18:00 when the daily review is on."}
            </p>
          </div>
        </div>
      )}

      {decided.length > 0 && (
        <>
          <h3 className="mb-2 mt-6 flex items-baseline gap-2 text-[13px] font-semibold">
            Decided <span className="text-[12px] font-normal text-muted">{decided.length}</span>
          </h3>
          <div className="@container overflow-hidden rounded-lg border border-line" data-testid="reviews-decided">
            {decided.map((s) => (
              <DecidedRow key={s.id} {...rowProps(s)} />
            ))}
          </div>
        </>
      )}

      <Moved
        info={info}
        onSubject={(id) => {
          // Its row may be one a filter hides: show every kind before moving to it.
          setFilter("all");
          setExpanded(id);
          window.setTimeout(() => focusRow(id), 0);
        }}
      />
      <Footer info={info} onTab={onTab} />

      <Modal open={evidenceSubject !== null} onClose={() => setEvidenceOf(null)} title="Evidence" side width={560}>
        {evidenceSubject && <EvidencePanel subject={evidenceSubject} open={open} coverage={coverage} />}
      </Modal>
    </div>
  );
}

/** The time now, ticking each minute while an agent prepares a fix, for its "so far". */
function useNow(ticking: boolean): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(new Date().toISOString()), 60_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return ticking ? now : new Date().toISOString();
}

function nextReview(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "on Sunday at 18:00";
  return `${date.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })} at ${localTime(iso)}`;
}

function Title({ title, subtitle, aside }: { title: string; subtitle: string; aside?: string }) {
  return (
    <div className="mb-4 flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h2 className="text-[17px] font-semibold" data-testid="reviews-week-title">{title}</h2>
        <p className="mt-1 max-w-[760px] text-[12.5px] text-muted">{subtitle}</p>
      </div>
      {aside && <span className="shrink-0 pt-1 text-[12px] text-muted">{aside}</span>}
    </div>
  );
}

function Chip({ on, onClick, testId, children }: { on: boolean; onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      data-testid={testId}
      className={cx(
        "inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[12px]",
        on ? "border-line-strong bg-raised text-fg" : "border-line text-muted hover:bg-hover hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

function ListHead({ all, some, disabled, onAll }: { all: boolean; some: boolean; disabled: boolean; onAll: (on: boolean) => void }) {
  return (
    <div className={cx(GRID, "h-8 border-b border-line bg-panel px-3 text-[11px] font-medium uppercase tracking-wide text-muted")}>
      <input
        type="checkbox"
        checked={all}
        ref={(el) => {
          if (el) el.indeterminate = some && !all;
        }}
        disabled={disabled}
        onChange={(event) => onAll(event.target.checked)}
        aria-label="Select every personal instruction"
        className="accent-accent"
      />
      <span>Kind</span>
      <span>Subject · by weight</span>
      <span>This week</span>
      <span className="hidden @3xl:block">Fix</span>
      <span className="text-right">Decide</span>
    </div>
  );
}

interface RowProps {
  subject: ReviewSubject;
  now: string;
  focused: boolean;
  expanded: boolean;
  busy: string | null;
  error: string | null;
  answer: string;
  onAnswer: (text: string) => void;
  onToggle: () => void;
  onFocus: () => void;
  rowRef: (el: HTMLButtonElement | null) => void;
  answerRef: (el: HTMLInputElement | null) => void;
  onAct: (what: "primary" | "decline" | "later") => void;
  onUndo: () => void;
  onEvidence: () => void;
  open: OpenSource;
}

function busyWith(busy: string | null, action: string, id: string): boolean {
  return busy !== null && busy.startsWith(`${action}:`) && busy.split(":")[1]!.split(",").includes(id);
}

function SubjectRow(props: RowProps & { checked: boolean; onCheck: () => void }) {
  const { subject: s, now, focused, expanded, busy, checked, onCheck, onToggle, onFocus, rowRef, onAct } = props;
  const kind = KINDS[kindOf(s)];
  const measure = weekMeasure(s);
  const trend = measureNow(s.measure).trend;
  const fix = fixSummary(s, now);
  const primary = primaryAction(s);
  const code = s.code_fix;
  return (
    <div
      className={cx("border-b border-l-2 border-b-line last:border-b-0", focused ? "border-l-accent bg-hover/60" : "border-l-transparent", expanded && "bg-hover/40")}
      onFocus={onFocus}
      data-testid="reviews-subject"
      data-subject={s.id}
      data-kind={kindOf(s)}
    >
      <div className={cx(GRID, "min-h-11 px-3 py-2")}>
        {kindOf(s) === "instruction" ? (
          <input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Select “${s.title}” to apply with the other instructions`} className="accent-accent" />
        ) : (
          <span />
        )}
        <span>
          <Badge tone={kind.tone}>{kind.short}</Badge>
        </span>
        <button
          type="button"
          ref={rowRef}
          onClick={onToggle}
          aria-expanded={expanded}
          className="min-w-0 rounded text-left focus-visible:outline-2 focus-visible:outline-accent"
          data-testid="reviews-subject-toggle"
        >
          <span className="block text-[13px] leading-snug">{s.title}</span>
          {kindOf(s) === "code" && (
            <span className="mt-0.5 block truncate text-[11.5px] text-muted">
              {code ? (code.state === "not_started" ? `Not started: ${code.reason ?? "its agent could not start"}` : codeFixLine(code, now)) : "Not prepared yet"}
            </span>
          )}
          {s.worse_since_declined && <span className="mt-0.5 block text-[11.5px] text-attention">Back: worse since you declined it</span>}
        </button>
        <span className="text-[12.5px]" title={measure.title}>
          {measure.text}
          {trend && <span className="ml-1 text-faint">{TREND_MARK[trend]}</span>}
          <span className="block truncate text-[11px] text-muted">{s.measure.label}</span>
        </span>
        <span className="hidden min-w-0 items-center gap-1.5 text-[12px] text-muted @3xl:flex">
          <span className="shrink-0">{FIX_ICONS[fix.icon]}</span>
          <span className="truncate">{fix.text}</span>
        </span>
        <span className="flex items-center justify-end gap-0.5">
          <Button
            size="sm"
            onClick={() => onAct("primary")}
            disabled={primary.disabled !== null}
            title={primary.disabled ?? `${primary.label} (A)`}
            busy={busyWith(busy, primary.action === "prepare" ? "prepare" : primary.action, s.id)}
            data-testid="reviews-row-primary"
          >
            {primary.action === "done" ? "Did it" : primary.action === "prepare" ? "Prepare" : primary.label}
          </Button>
          <IconButton title="Decline (D)" onClick={() => onAct("decline")} disabled={busy !== null} data-testid="reviews-row-decline">
            {busyWith(busy, "decline", s.id) ? <Spinner size={12} /> : <X size={13} />}
          </IconButton>
          <IconButton title="Later (L)" onClick={() => onAct("later")} disabled={busy !== null} data-testid="reviews-row-later">
            {busyWith(busy, "later", s.id) ? <Spinner size={12} /> : <Clock size={13} />}
          </IconButton>
        </span>
      </div>
      {props.error && !expanded && <Refusal text={props.error} className="mx-3 mb-2" />}
      {expanded && <Card {...props} decided={false} />}
    </div>
  );
}

function DecidedRow(props: RowProps) {
  const { subject: s, focused, expanded, busy, onToggle, onFocus, rowRef, onUndo } = props;
  const kind = KINDS[kindOf(s)];
  const line = decidedLine(s);
  const action = decidedAction(s);
  const decision = standingDecision(s);
  const together = decision?.subject_ids.length ?? 1;
  return (
    <div
      className={cx("border-b border-l-2 border-b-line last:border-b-0", focused ? "border-l-accent bg-hover/60" : "border-l-transparent")}
      onFocus={onFocus}
      data-testid="reviews-decided-row"
      data-subject={s.id}
      data-state={s.state}
    >
      <div className={cx(GRID, "min-h-11 px-3 py-2")}>
        <span />
        <span>
          <Badge tone={kind.tone}>{kind.short}</Badge>
        </span>
        <button
          type="button"
          ref={rowRef}
          onClick={onToggle}
          aria-expanded={expanded}
          className="min-w-0 rounded text-left text-[13px] leading-snug text-muted focus-visible:outline-2 focus-visible:outline-accent"
        >
          {s.title}
        </button>
        <span>
          <Badge tone={line.tone}>
            {s.state === "applied" || s.state === "done" ? <Check size={11} /> : s.state === "declined" ? <X size={11} /> : s.state === "later" ? <Clock size={11} /> : null}
            {line.label}
          </Badge>
        </span>
        <span className="hidden truncate text-[12px] text-muted @3xl:block" title={decision?.note ?? undefined}>
          {line.detail}
        </span>
        <span className="flex justify-end">
          {action &&
            (action.kind === "undo" ? (
              <Button
                size="sm"
                variant={s.state === "applied" ? "secondary" : "ghost"}
                onClick={onUndo}
                disabled={busy !== null}
                busy={decision ? busy === `undo:${decision.id}` : false}
                title={together > 1 ? `Decided together with ${plural(together - 1, "other subject")}: this undoes all ${together}` : undefined}
                data-testid="reviews-undo"
              >
                {s.state === "applied" && <Undo2 size={12} />} {together > 1 ? `${action.label} all ${together}` : action.label}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={onToggle} data-testid="reviews-decide-now">
                {action.label}
              </Button>
            ))}
        </span>
      </div>
      {props.error && !expanded && <Refusal text={props.error} className="mx-3 mb-2" />}
      {expanded && <Card {...props} decided={s.state !== "later"} />}
    </div>
  );
}

function Refusal({ text, className }: { text: string; className?: string }) {
  return (
    <p role="alert" className={cx("rounded-md border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-[12px] text-fg", className)} data-testid="reviews-refusal">
      {text}
    </p>
  );
}

/** A subject unfolded: its evidence, measure, fix, risk, and the decision. */
function Card({ subject: s, now, busy, error, answer, onAnswer, answerRef, onAct, onUndo, onEvidence, open, decided }: RowProps & { decided: boolean }) {
  const kind = kindOf(s);
  const primary = primaryAction(s);
  const decision = standingDecision(s);
  const laterTogether = s.state === "later" ? decision?.subject_ids.length ?? 1 : 1;
  return (
    <div className="border-t border-line px-4 pb-4 pt-3 @3xl:pl-[150px]" data-testid="reviews-card">
      {s.summary && <h4 className="text-[14px] font-medium leading-snug">{s.summary}</h4>}
      <div className="mt-1 text-[12px] text-muted">
        {KINDS[kind].label} · {scopeOf(s)}
      </div>
      <dl className="mt-3 grid grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-3 text-[12.5px] @3xl:grid-cols-[110px_minmax(0,1fr)]">
        <Fact label="Evidence">
          <EvidenceLine subject={s} onEvidence={onEvidence} />
        </Fact>
        <Fact label="Measure">
          <MeasureCells subject={s} />
        </Fact>
        <Fact label="Weight">
          {s.weight.value} min a week: {s.weight.counted ? "" : "at least "}
          {plural(s.weight.occurrences, "time")} × {s.weight.minutes_each} min
          {s.weight.cost_reason && <span className="block text-[12px] text-muted">{s.weight.cost_reason}</span>}
        </Fact>
        <Fact label={kind === "external" ? "Proposed change" : kind === "code" ? "Fix" : "Prepared fix"}>
          <FixBlock subject={s} now={now} open={open} />
        </Fact>
        {kind === "code" && s.code_fix && (
          <Fact label="Agent">
            {codeFixLine(s.code_fix, now)}
            {s.code_fix.started_at ? (
              <span className="text-muted"> · started {shortDay(s.code_fix.started_at)} {localTime(s.code_fix.started_at)}</span>
            ) : (
              <span className="text-muted"> · not started: nothing spent</span>
            )}
            {s.code_fix.cost_usd !== undefined && <span className="block text-[11.5px] text-muted">Cost as its agent reported it (API-equivalent, not your plan's bill).</span>}
          </Fact>
        )}
        <Fact label="Risk">
          <Risk subject={s} />
        </Fact>
        {s.withdrawal && (
          <Fact label="Withdrawn">
            No effect in the two weeks after it was applied ({s.withdrawal.after.map((w) => w.count).join(" + ")}) against the two before (
            {s.withdrawal.before.map((w) => w.count).join(" + ")}): the review took it back on {shortDay(s.withdrawal.at)}.
          </Fact>
        )}
        {decided && decision && <DecisionFacts subject={s} />}
      </dl>
      {error && <Refusal text={error} className="mt-3" />}
      {!decided && (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onClick={() => onAct("primary")}
              disabled={primary.disabled !== null}
              title={primary.disabled ?? undefined}
              busy={busyWith(busy, primary.action, s.id)}
              data-testid="reviews-card-primary"
            >
              {primary.action === "prepare" ? <Play size={12} /> : <Check size={12} />} {primary.label}
            </Button>
            <Button onClick={() => onAct("decline")} disabled={busy !== null} busy={busyWith(busy, "decline", s.id)} data-testid="reviews-card-decline">
              Decline
            </Button>
            {s.state === "later" && (
              <Button variant="ghost" onClick={onUndo} disabled={busy !== null} data-testid="reviews-undo-later">
                <Undo2 size={12} /> Undo Later{laterTogether > 1 ? ` for all ${laterTogether}` : ""}
              </Button>
            )}
            {s.state === "open" && (
              <Button variant="ghost" onClick={() => onAct("later")} disabled={busy !== null} busy={busyWith(busy, "later", s.id)} data-testid="reviews-card-later">
                <Clock size={12} /> Later
              </Button>
            )}
            <label className="relative min-w-[200px] flex-1">
              <span className="sr-only">Your answer, sent with the decision</span>
              <input
                ref={answerRef}
                value={answer}
                maxLength={2000}
                onChange={(event) => onAnswer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && answer.trim()) {
                    event.preventDefault();
                    onAct("decline");
                  } else if (event.key === "Escape") {
                    event.currentTarget.blur();
                  }
                }}
                placeholder="No, because…"
                className={cx(inputClass, "w-full pr-8")}
                data-testid="reviews-answer"
              />
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2">
                <Kbd>↵</Kbd>
              </span>
            </label>
          </div>
          <p className="mt-2 text-[12px] text-muted">{hintOf(s)} An answer typed here is sent with your decision; ↵ declines with it.</p>
        </>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function scopeOf(s: ReviewSubject): string {
  const fix = s.fix;
  switch (fix.kind) {
    case "instruction":
      return fix.agents.map((a) => INSTRUCTION_FILES[a]).join(" · ");
    case "permission":
      return `${AGENTS[fix.agent]} · ${fix.agent === "claude" ? "~/.claude/settings.json" : "its settings"}`;
    case "code":
      return fix.repos.join(", ");
    case "external":
      return fix.system;
  }
}

function hintOf(s: ReviewSubject): string {
  const fix = s.fix;
  switch (fix.kind) {
    case "instruction":
      return fix.agents.length > 1 ? "Apply writes the line in both files now." : "Apply writes the line now.";
    case "permission":
      return "Allow writes the rule now. A permission is applied separately, never with the personal instructions.";
    case "external":
      return "Chauffeur does nothing in it: I did it records that you made the change.";
    case "code": {
      const code = s.code_fix;
      if (!code || code.state === "not_started") return "Prepare now starts the agent in a workspace of its own; the subject then shows Preparing.";
      if (code.state === "draft_ready" && code.pull_requests.length > 0 && code.pull_requests.every((p) => p.merged_at)) {
        return "You merged it already: Apply records the decision and marks nothing.";
      }
      if (code.state === "draft_ready") return "Apply marks its draft pull request ready for review; you merge it yourself. Decline closes it, archives its workspace and stops its agent.";
      return "Apply is available once its draft pull request is open. Decline stops its agent, closes its draft and archives its workspace.";
    }
  }
}

function EvidenceLine({ subject: s, onEvidence }: { subject: ReviewSubject; onEvidence: () => void }) {
  if (!s.evidence.length) return <span className="text-muted">No source event cited.</span>;
  const days = new Set(s.evidence.map((e) => localDay(e.at))).size;
  const workspaces = new Set(s.evidence.map((e) => e.workspace_id)).size;
  return (
    <>
      {plural(s.evidence.length, "observation")} on {plural(days, "separate day")}, in {plural(workspaces, "workspace")}.{" "}
      <button type="button" className="inline-flex items-center gap-0.5 text-accent hover:underline" onClick={onEvidence} data-testid="reviews-see-evidence">
        See the {plural(s.evidence.length, "observation")} <ChevronRight size={11} />
      </button>
    </>
  );
}

function MeasureCells({ subject: s }: { subject: ReviewSubject }) {
  const m = s.measure;
  const now = measureNow(m);
  if (now.count === null) {
    return (
      <span className="text-muted">
        {m.label}: the review cannot count it ({m.counting.kind === "unknown" ? m.counting.description : "no week counted yet"}). Unknown, never zero.
      </span>
    );
  }
  const weeks = m.weeks.slice(-4);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <div className="inline-flex overflow-hidden rounded-md border border-line" data-testid="reviews-measure">
        {weeks.map((w) => (
          <div key={w.week_end} className="border-line px-2.5 py-1 [&:not(:last-child)]:border-r">
            <div className="text-[10.5px] uppercase tracking-wide text-muted">{weekLabel(w.week_end)}</div>
            <div className="text-[12.5px]">{w.count}</div>
          </div>
        ))}
      </div>
      <span className="text-[12px] text-muted">{m.label}</span>
      {now.trend && <Badge tone={trendBadge(now.trend).tone}>{trendBadge(now.trend).label}</Badge>}
    </div>
  );
}

function Diff({ files }: { files: Array<{ path: string; lines: Array<{ sign: "+" | " "; text: string }> }> }) {
  return (
    <div className="overflow-hidden rounded-md border border-line font-mono text-[11.5px]" data-testid="reviews-diff">
      {files.map((file, i) => (
        <div key={file.path} className={cx(i > 0 && "border-t border-line")}>
          <div className="flex items-center gap-1.5 bg-panel px-2.5 py-1.5 font-sans text-[12px]">
            <File size={12} className="text-muted" />
            <b className="font-medium">{file.path}</b>
            <span className="ml-auto text-success">+{file.lines.filter((l) => l.sign === "+").length}</span>
          </div>
          {file.lines.map((line, j) => (
            <div key={j} className={cx("flex gap-2 px-2.5 py-0.5 whitespace-pre-wrap break-words", line.sign === "+" ? "bg-success/10 text-fg" : "text-muted")}>
              <span className={cx("w-2 shrink-0 select-none", line.sign === "+" && "text-success")}>{line.sign}</span>
              <span className="min-w-0">{line.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function FixBlock({ subject: s, now, open }: { subject: ReviewSubject; now: string; open: OpenSource }) {
  const fix = s.fix;
  switch (fix.kind) {
    case "instruction":
      return (
        <>
          <p className="mb-2">Adds this line to {fix.agents.length > 1 ? "both agents'" : `${AGENTS[fix.agents[0] ?? "claude"]}'s`} personal instructions, as a list item at the end.</p>
          <Diff files={instructionDiff([s]).map((f) => ({ path: f.path, lines: f.lines.map((text) => ({ sign: "+" as const, text })) }))} />
        </>
      );
    case "permission":
      return (
        <>
          <p className="mb-2">Adds an allow rule for {AGENTS[fix.agent]}, at the end of its permissions.</p>
          <Diff
            files={[
              {
                path: fix.agent === "claude" ? "~/.claude/settings.json" : `${AGENTS[fix.agent]}'s settings`,
                lines: [
                  { sign: " ", text: '"permissions": { "allow": [' },
                  { sign: "+", text: `  ${JSON.stringify(fix.rule)}` },
                ],
              },
            ]}
          />
        </>
      );
    case "external":
      return (
        <>
          <ol className="list-decimal space-y-1 pl-5" data-testid="reviews-steps">
            {fix.steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
          <Button
            size="sm"
            variant="ghost"
            className="mt-2"
            onClick={() =>
              void navigator.clipboard
                .writeText(stepsText(fix.system, fix.steps))
                .then(() => toast("Steps copied"))
                .catch((error: unknown) => toast(`Could not copy the steps: ${errorMessage(error)}`, "error"))
            }
          >
            <Copy size={12} /> Copy the steps
          </Button>
        </>
      );
    case "code":
      return <CodeFix subject={s} brief={fix.brief} now={now} open={open} />;
  }
}

function CodeFix({ subject: s, brief, now, open }: { subject: ReviewSubject; brief: string; now: string; open: OpenSource }) {
  const code = s.code_fix;
  const name = useApp((state) => (code?.workspace_id ? state.workspaces[code.workspace_id]?.title ?? state.workspaces[code.workspace_id]?.slug : undefined));
  const openWorkspace = (label: string) =>
    code?.workspace_id && code.chat_id ? (
      <button
        type="button"
        className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-accent hover:underline"
        onClick={() => void open(code.workspace_id!, code.chat_id!)}
        data-testid="reviews-open-fix-workspace"
      >
        {label} <ChevronRight size={11} />
      </button>
    ) : null;
  const briefBox = (
    <details className="mt-2 rounded-md border border-line bg-panel px-3 py-2 text-[12px]">
      <summary className="cursor-pointer text-muted">Brief for the agent</summary>
      <p className="mt-1.5 whitespace-pre-line">{brief}</p>
    </details>
  );
  const box = (icon: ReactNode, title: ReactNode, sub: ReactNode, action: ReactNode, tone?: "danger" | "attention") => (
    <div
      className={cx(
        "mb-2 flex items-start gap-2.5 rounded-md border px-3 py-2",
        tone === "danger" ? "border-danger/30 bg-danger/5" : tone === "attention" ? "border-attention/35 bg-attention/5" : "border-line bg-panel",
      )}
    >
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px]">{title}</div>
        <div className="text-[12px] text-muted">{sub}</div>
      </div>
      {action}
    </div>
  );
  const workspace = name ? `${name}` : "Its workspace";
  if (!code) {
    return (
      <>
        <p className="mb-2">The weekly review has not prepared this fix yet: no agent was started for it.</p>
        {briefBox}
      </>
    );
  }
  const left = code.left?.length ? (
    <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[12px] text-attention">
      {code.left.map((l) => (
        <li key={l}>{l}</li>
      ))}
    </ul>
  ) : null;
  switch (code.state) {
    case "not_started":
      return (
        <>
          {box(<AlertTriangle size={14} className="text-attention" />, "The review could not start the agent", code.reason ?? "No reason was reported.", null, "attention")}
          {briefBox}
        </>
      );
    case "preparing":
      return (
        <>
          <p className="mb-2">The review started an agent on its own, and it is still at work.</p>
          {box(<Spinner size={14} className="text-working" />, workspace, `Workspace · ${codeFixLine(code, now)}`, openWorkspace("Follow it"))}
          {briefBox}
          {left}
        </>
      );
    case "failed":
      return (
        <>
          {box(
            <AlertTriangle size={14} className="text-danger" />,
            "The fix is not ready",
            `${code.reason ?? "Its agent ended without a draft pull request."} The workspace is still there: carry on with its agent.`,
            openWorkspace("Open workspace"),
            "danger",
          )}
          {briefBox}
          {left}
        </>
      );
    case "draft_ready":
      return (
        <>
          <p className="mb-2">The review started an agent on its own; it opened {code.pull_requests.length > 1 ? "these draft pull requests" : "this draft pull request"}.</p>
          {box(<span className="mt-1 block h-2 w-2 rounded-full bg-success" />, workspace, `Workspace · ${codeFixLine(code, now)}`, openWorkspace("Open workspace"))}
          {code.pull_requests.map((pr) =>
            box(
              <GitPullRequestDraft size={14} className="text-muted" />,
              `#${pr.number} · ${pr.repo}`,
              pr.merged_at ? `Merged ${shortDay(pr.merged_at)}` : pr.closed_at ? `Closed ${shortDay(pr.closed_at)}` : pr.draft ? "Draft" : "Ready for review",
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 text-[12px] text-accent hover:underline"
                onClick={() => void openExternal(pr.url).catch((error: unknown) => toast(`Could not open the pull request: ${errorMessage(error)}`, "error"))}
              >
                Open PR <ExternalLink size={11} />
              </button>,
            ),
          )}
          {briefBox}
          {left}
        </>
      );
  }
}

function Risk({ subject: s }: { subject: ReviewSubject }) {
  const fix = s.fix;
  switch (fix.kind) {
    case "instruction":
      return (
        <span className="text-muted">
          Edits {fix.agents.length > 1 ? "two files" : "one file"} on this Mac. New chats follow it; running chats keep their instructions. Undo takes the line back out, and nothing else.
        </span>
      );
    case "permission":
      return (
        <div className="rounded-md border border-danger/60 px-3 py-2" data-testid="reviews-permission-allows">
          <b className="font-medium">This grants a right.</b> {permissionLine(fix.rule, fix.agent)}
        </div>
      );
    case "code":
      return (
        <span className="text-muted">
          Changes {fix.repos.join(", ")}
          {s.code_fix?.started_at ? ". The agent started without a click; nothing" : " once prepared. Nothing"} is merged: its pull request stays a draft until you apply, and
          you merge it yourself.
        </span>
      );
    case "external":
      return (
        <div className="border-l-2 border-attention pl-3">
          Chauffeur never changes {fix.system}. You make this change yourself, then tell the review it is done.
        </div>
      );
  }
}

function DecisionFacts({ subject: s }: { subject: ReviewSubject }) {
  const decision = standingDecision(s);
  if (!decision) return null;
  // A decision on several instructions wrote each of them: this card names its own.
  const writes = (decision.writes ?? []).filter((w) => w.subject_id === s.id);
  const others = decision.subject_ids.length - 1;
  return (
    <Fact label="Decision">
      {decidedLine(s).label} {shortDay(decision.recorded_at)} {localTime(decision.recorded_at)}
      {decision.note && <span className="text-muted"> · “{decision.note}”</span>}
      {others > 0 && <span className="block text-[12px] text-muted">Decided together with {plural(others, "other subject")}: Undo takes them all back.</span>}
      {writes.length > 0 && (
        <span className="block text-[12px] text-muted">
          Written in {[...new Set(writes.map((w) => w.path))].join(" and ")}.
          {writes.filter((w) => w.left).map((w) => ` Left in ${w.path}: ${w.left}.`)}
        </span>
      )}
      {s.state === "declined" && <span className="block text-[12px] text-muted">The review proposes it again only if it gets worse.</span>}
      {(s.state === "applied" || s.state === "done") && <span className="block text-[12px] text-muted">The next weekly review counts it again.</span>}
    </Fact>
  );
}

function Bulk({
  chosen,
  permissions,
  busy,
  error,
  onClear,
  onApply,
}: {
  chosen: ReviewSubject[];
  permissions: boolean;
  busy: boolean;
  error: string | null;
  onClear: () => void;
  onApply: () => void;
}) {
  const files = instructionDiff(chosen);
  const lines = files.reduce((n, f) => n + f.lines.length, 0);
  return (
    <div className="mb-3" data-testid="reviews-bulk">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-2 text-[12.5px]">
        <b className="font-medium">{plural(chosen.length, "personal instruction")} selected</b>
        <span className="text-muted">
          {plural(files.length, "file")} on this Mac · <span className="text-success">+{lines}</span> · one Undo takes them all back
        </span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
        <Button size="sm" variant="primary" onClick={onApply} busy={busy} data-testid="reviews-apply-selected">
          <Check size={12} /> Apply {plural(chosen.length, "instruction")}
        </Button>
      </div>
      <Diff files={files.map((f) => ({ path: f.path, lines: f.lines.map((text) => ({ sign: "+" as const, text })) }))} />
      {error && <Refusal text={error} className="mt-2" />}
      {permissions && (
        <p className="mt-2 text-[12px] text-muted">
          A permission is not in this change: it grants an agent a right, so it is applied separately, from its own row.
        </p>
      )}
    </div>
  );
}

function KeysHint() {
  const keys: Array<[string[], string]> = [
    [["J", "K"], "Move"],
    [["↵"], "Open"],
    [["A"], "Apply"],
    [["D"], "Decline"],
    [["L"], "Later"],
    [["R"], "Answer"],
    [["X"], "Select an instruction"],
  ];
  return (
    <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted" data-testid="reviews-keys">
      {keys.map(([k, label]) => (
        <span key={label} className="inline-flex items-center gap-1">
          {k.map((x) => (
            <Kbd key={x}>{x}</Kbd>
          ))}{" "}
          {label}
        </span>
      ))}
    </div>
  );
}

function Moved({ info, onSubject }: { info: ReviewsInfo; onSubject: (id: string) => void }) {
  const rows = movedRows(info);
  const [why, setWhy] = useState<string | null>(null);
  if (!rows.length) return null;
  return (
    <section data-testid="reviews-moved">
      <div className="mb-2 mt-7 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-semibold">What moved</h3>
        <span className="text-[12px] text-muted">
          Counted again by the review on its own{info.counted_week ? `, week of ${weekLabel(info.counted_week)}` : ""}. Nothing to do.
        </span>
      </div>
      <div className="divide-y divide-line overflow-hidden rounded-lg border border-line">
        {rows.map((row) => {
          const s = row.subject;
          const key = `${row.move.subject_id}:${row.move.kind}`;
          return (
            <div key={key} className="px-4 py-2.5" data-testid="reviews-moved-row">
              <div className="flex items-center gap-4">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px]">
                    {row.move.kind === "withdrawn" ? "Withdrawn: " : ""}
                    {row.title}
                  </div>
                  <div className="text-[12px] text-muted">
                    {s ? `${s.measure.label}${movedNote(row.move.kind, s)}` : "Its measure, as counted at the weekly review"}
                  </div>
                </div>
                <div className="shrink-0 text-[13px] tabular-nums">
                  {row.move.kind === "withdrawn" && s?.withdrawal ? (
                    <button type="button" className="inline-flex items-center gap-0.5 text-[12.5px] text-accent hover:underline" onClick={() => setWhy(why === key ? null : key)} aria-expanded={why === key}>
                      Why {why === key ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    </button>
                  ) : (
                    row.value
                  )}
                </div>
                <div className="w-24 shrink-0 text-right">
                  <Badge tone={row.badge.tone}>{row.badge.label}</Badge>
                </div>
                {s && row.move.kind !== "withdrawn" ? (
                  <IconButton title="Show the subject" onClick={() => onSubject(s.id)}>
                    <ChevronRight size={13} />
                  </IconButton>
                ) : (
                  <span className="w-6 shrink-0" />
                )}
              </div>
              {why === key && s?.withdrawal && (
                <p className="mt-1.5 text-[12px] text-muted">
                  The two weeks after it was applied ({s.withdrawal.after.map((w) => `${weekLabel(w.week_end)}: ${w.count}`).join(", ")}) add up to no fewer than the two before (
                  {s.withdrawal.before.map((w) => `${weekLabel(w.week_end)}: ${w.count}`).join(", ")}). The review took back what applying it wrote, and nothing else.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function movedNote(kind: string, s: ReviewSubject): string {
  if (kind === "new") return " · New this week";
  if (kind === "returned") return " · You declined it; it got worse, so it is back";
  if (kind === "withdrawn") return " · No effect after two weeks";
  return isOpen(s) ? " · A subject above" : " · Decided";
}

function Footer({ info, onTab }: { info: ReviewsInfo; onTab: (tab: ReviewsTab) => void }) {
  const link = (tab: ReviewsTab, icon: ReactNode, label: string) => (
    <button type="button" className="inline-flex items-center gap-1 text-accent hover:underline" onClick={() => onTab(tab)} data-testid={`reviews-footer-${tab}`}>
      {icon} {label}
    </button>
  );
  return (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[12px] text-muted">
      <span>
        {info.counted_week ? `Measures counted for the week of ${weekLabel(info.counted_week)}` : "No weekly count yet"}
        {info.reports.length > 0 && ` · ${plural(info.reports.length, "review report")}`}
      </span>
      <span className="flex gap-4">
        {link("patterns", <Layers size={12} />, "Patterns")}
        {link("experiments", <FlaskConical size={12} />, "Experiments")}
        {link("history", <History size={12} />, "Report history")}
      </span>
    </div>
  );
}

function EvidencePanel({ subject: s, open, coverage }: { subject: ReviewSubject; open: OpenSource; coverage: ReactNode }) {
  const [all, setAll] = useState(false);
  const evidence = [...s.evidence].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const shown = all ? evidence : evidence.slice(0, EVIDENCE_PAGE);
  const days = new Set(evidence.map((e) => localDay(e.at))).size;
  const workspaces = new Set(evidence.map((e) => e.workspace_id)).size;
  const typed = evidence.filter((e) => e.human).length;
  return (
    <div data-testid="reviews-evidence">
      <h2 className="text-[15px] font-semibold leading-snug">{s.title}</h2>
      <p className="mt-1 text-[12.5px] text-muted">
        First proposed {shortDay(s.first_proposed)}
        {s.measure.weeks.length > 0 && ` · counted ${weekLabel(s.measure.weeks.at(-1)!.week_end)}`}
      </p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Badge>{plural(evidence.length, "observation")}</Badge>
        {typed > 0 && <Badge>{plural(typed, "message")} you typed</Badge>}
        <Badge>{plural(days, "separate day")}</Badge>
        <Badge>{plural(workspaces, "workspace")}</Badge>
      </div>
      {s.summary && <p className="mt-3 rounded-md border border-line bg-raised px-3 py-2 text-[12px] leading-relaxed text-muted">{s.summary}</p>}
      <h3 className="mb-1 mt-5 text-[13px] font-semibold">Original observations</h3>
      <p className="mb-2 text-[12px] text-muted">One per chat and local day, as the daemon supplied them to the review.</p>
      {shown.length ? (
        <ul className="divide-y divide-line">
          {shown.map((e) => (
            <Observation key={e.id} evidence={e} open={open} />
          ))}
        </ul>
      ) : (
        <p className="text-[12.5px] text-muted">The review cites no source event for this subject.</p>
      )}
      {!all && evidence.length > shown.length && (
        <button type="button" className="mt-2 inline-flex items-center gap-0.5 text-[12.5px] text-accent hover:underline" onClick={() => setAll(true)}>
          Show {evidence.length - shown.length} more <ChevronRight size={11} />
        </button>
      )}
      <h3 className="mb-1 mt-5 text-[13px] font-semibold">Coverage</h3>
      {coverage}
    </div>
  );
}

function Observation({ evidence: e, open }: { evidence: ReviewEvidence; open: OpenSource }) {
  return (
    <li className="grid grid-cols-[64px_minmax(0,1fr)] gap-3 py-2.5 text-[12.5px]" data-testid="reviews-observation">
      <div>
        <div>{shortDay(e.at)}</div>
        {localTime(e.at) && <div className="text-[11.5px] text-muted">{localTime(e.at)}</div>}
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-2">
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-0.5 text-left text-accent hover:underline"
            onClick={() => void open(e.workspace_id, e.chat_id, e.source_seq)}
            data-testid="reviews-source-link"
          >
            <span className="truncate">{e.workspace}</span> <ChevronRight size={11} className="shrink-0" />
          </button>
          <span className="text-[11px] text-muted">{e.human ? "Your message" : "Not typed by you"}</span>
        </div>
        {e.quote && <div className="mt-0.5 line-clamp-3 break-words text-muted">{cleanExcerpt(e.quote, 300)}</div>}
      </div>
    </li>
  );
}
