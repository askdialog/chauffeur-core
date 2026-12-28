// A line of the automations' list: what it does, when, what the last run gave, when the next one
// is, and whether it is on. The weekly review, which Chauffeur brings, is one of them.

import type { RoutineInfo } from "@chauffeur/protocol";
import { ClipboardCheck, Repeat } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { firstWords, nextRun, type Result, reviewResult } from "@/lib/automations";
import { afterWords, dayText, scheduleText } from "@/lib/routines";
import { reviewIndicator } from "@/lib/workspaceOrder";
import { loadReviews, openAutomation, showPage, useApp } from "@/state/app";
import { setActive, setReviewsOn, useAnswerable, useLastResult } from "@/state/automations";
import { Badge, cx, Toggle } from "../ui";
import { RunIcon } from "./common";

/** The columns, a narrow page saying under the name when it runs. */
const COLUMNS =
  "grid grid-cols-[28px_minmax(0,6fr)_minmax(0,5fr)_36px] items-center gap-3 px-3 @4xl:grid-cols-[28px_minmax(0,1fr)_150px_290px_130px_36px]";

export function AutomationsHead() {
  return (
    <div role="row" className={cx(COLUMNS, "min-h-[30px] text-[11.5px] text-muted")}>
      <span role="columnheader" className="col-start-2">
        Automation
      </span>
      <span role="columnheader" className="hidden @4xl:block">
        When
      </span>
      <span role="columnheader">Last result</span>
      <span role="columnheader" className="hidden @4xl:block">
        Next run
      </span>
      <span role="columnheader">Active</span>
    </div>
  );
}

export function AutomationRow({ routine: told }: { routine: RoutineInfo }) {
  const routine = useAnswerable(told);
  const { name, prompt, schedule } = routine.spec;
  const archived = useApp((s) => s.workspaces[routine.workspace_id]?.state === "archived");
  return (
    <Row
      icon={<Repeat size={15} />}
      name={name}
      tag={routine.state === "draft" ? "Draft" : archived ? "Archived" : null}
      about={firstWords(prompt)}
      when={scheduleText(schedule)}
      result={useLastResult(routine)}
      next={nextRun(routine, new Date())}
      onOpen={() => openAutomation(routine.id)}
    >
      <Switch on={routine.state === "active"} label={`Run ${name} on its schedule`} onChange={(on) => setActive(routine, on)} />
    </Row>
  );
}

export function WeeklyReviewRow() {
  const reviews = useApp((s) => s.reviews);
  const workspaces = useApp((s) => s.workspaces);
  const on = useApp((s) => s.dailyReview?.enabled);
  // Read as the page opens, and again when the setting changes: their next run goes with it.
  useEffect(() => void loadReviews(), [on]);
  const now = new Date();
  return (
    <Row
      icon={<ClipboardCheck size={15} />}
      name="Weekly review"
      tag="Built in"
      about="Finds what costs you time"
      when="Sundays at 18:00"
      result={reviewResult(reviews, reviewIndicator(workspaces), now)}
      next={on && reviews?.next_weekly ? dayText(reviews.next_weekly, now) : "None"}
      onOpen={() => showPage("reviews")}
    >
      <Switch
        on={on ?? false}
        disabled={on === undefined}
        label="Review my sessions every day, and the week on Sunday"
        title="Reviews your sessions every day at 18:00, and the week on Sunday."
        onChange={setReviewsOn}
      />
    </Row>
  );
}

const TONES: Partial<Record<Result["state"], string>> = {
  waits: "bg-attention/12 text-attention",
  failed: "bg-danger/12 text-danger",
  blocked: "bg-danger/12 text-danger",
  decide: "bg-accent/12 text-accent",
};

function Row({
  icon,
  name,
  tag,
  about,
  when,
  result,
  next,
  onOpen,
  children,
}: {
  icon: ReactNode;
  name: string;
  tag: string | null;
  about: string;
  when: string;
  /** Null until known. */
  result: Result | null;
  next: string;
  onOpen: () => void;
  /** Its switch. */
  children: ReactNode;
}) {
  return (
    <div role="row" className={cx(COLUMNS, "group/row relative min-h-[55px] border-t border-line py-1.5 last:rounded-b-[7px] hover:bg-hover")} data-automation={name}>
      <span aria-hidden className={cx("flex h-7 w-7 items-center justify-center rounded-md", (result && TONES[result.state]) ?? "bg-raised text-muted")}>
        {icon}
      </span>
      <div role="cell" className="min-w-0">
        <span className="flex items-center gap-2">
          {/* The whole row opens it; its switch stays above. */}
          <button
            type="button"
            onClick={onOpen}
            className="min-w-0 truncate text-[13px] font-semibold text-fg after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline focus-visible:after:-outline-offset-1 focus-visible:after:outline-accent group-last/row:after:rounded-b-[7px]"
          >
            {name}
          </button>
          {tag && <Badge>{tag}</Badge>}
        </span>
        <span className="hidden truncate text-[12px] text-muted @4xl:block">{about}</span>
        <span className="block truncate text-[12px] text-muted @4xl:hidden">
          {when} · next: {afterWords(next)}
        </span>
      </div>
      <div role="cell" className="hidden text-[12px] text-muted @4xl:block">
        {when}
      </div>
      <div role="cell" className="flex min-w-0 items-start gap-1.5 text-[12px]" data-testid="last-result">
        {result ? (
          <>
            <RunIcon state={result.state} size={13} className="mt-[2px]" />
            <span className="min-w-0">
              <span className="block truncate text-fg">{result.text}</span>
              {result.when && <span className="block truncate text-[11px] text-faint">{result.when}</span>}
            </span>
          </>
        ) : (
          <span className="text-faint">…</span>
        )}
      </div>
      <div role="cell" className="hidden text-[12px] text-muted @4xl:block">
        {next}
      </div>
      <div role="cell" className="relative">
        {children}
      </div>
    </div>
  );
}

function Switch({ on, label, title, disabled, onChange }: { on: boolean; label: string; title?: string; disabled?: boolean; onChange: (on: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={title ?? (on ? "Pause it" : "Run it on its schedule")}
      disabled={disabled || busy}
      onClick={() => {
        setBusy(true);
        void onChange(!on).finally(() => setBusy(false));
      }}
      className="flex h-6 items-center rounded-full disabled:opacity-60"
    >
      <Toggle on={on} />
    </button>
  );
}
