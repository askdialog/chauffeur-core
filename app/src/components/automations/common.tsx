// What the list of the automations and the page of one share.

import type { AgentModels, RoutineInfo } from "@chauffeur/protocol";
import { ArrowLeft, Check, CircleAlert, CircleDashed, CircleDot, CircleQuestionMark, CircleSlash, Contrast, type LucideIcon, MessageCircleQuestion, Pencil, RotateCw, Unplug, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import type { Result } from "@/lib/automations";
import { loadModels, showPage, useApp } from "@/state/app";
import { cx, proseFieldProps, Spinner } from "../ui";

const ICONS: Record<Exclude<Result["state"], "works">, [LucideIcon, string]> = {
  waits: [MessageCircleQuestion, "text-attention"],
  retries: [RotateCw, "text-muted"],
  failed: [X, "text-danger"],
  blocked: [CircleAlert, "text-danger"],
  done: [Check, "text-success"],
  partial: [Contrast, "text-attention"],
  undeclared: [CircleQuestionMark, "text-muted"],
  decide: [CircleDot, "text-accent"],
  draft: [Pencil, "text-faint"],
  never: [CircleDashed, "text-faint"],
  deleted: [CircleSlash, "text-faint"],
};

/** Where a run stands. */
export function RunIcon({ state, size, className }: { state: Result["state"]; size: number; className?: string }) {
  if (state === "works") return <Spinner size={size} className={cx("shrink-0 text-working", className)} />;
  const [Icon, tone] = ICONS[state];
  return <Icon size={size} className={cx("shrink-0", tone, className)} />;
}

/** The names of this machine's models, where a run runs: read once something shows them. */
export function useModelNames(): AgentModels[] | null {
  const catalog = useApp((s) => s.models);
  useEffect(() => {
    if (!catalog) void loadModels();
  }, [catalog]);
  return catalog;
}

/** Starts the header of a page the list leads to. */
export function BackToAutomations() {
  return (
    <>
      <button type="button" onClick={() => showPage("automations")} className="flex h-6 shrink-0 items-center gap-1.5 rounded-md text-[12.5px] text-muted hover:text-fg" data-testid="back-to-automations">
        <ArrowLeft size={14} /> Automations
      </button>
      <span className="text-faint">/</span>
    </>
  );
}

/** A line to write in that starts something; its buttons follow the field. */
export function LineField({
  icon,
  label,
  placeholder,
  value,
  onChange,
  onSubmit,
  disabled,
  locked,
  testId,
  children,
}: {
  icon: ReactNode;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  /** Not to be written in for now, but keeping the keyboard. */
  locked?: boolean;
  testId: string;
  children: ReactNode;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      className="flex h-11 items-center gap-2 rounded-lg border border-line-strong bg-panel pr-2 pl-3 focus-within:border-accent"
      data-keep-clear
    >
      <span className="shrink-0 text-accent">{icon}</span>
      <input
        {...proseFieldProps}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        readOnly={locked}
        aria-label={label}
        placeholder={placeholder}
        className="h-full min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-muted"
        data-testid={testId}
      />
      {children}
    </form>
  );
}

/** What stops an automation, why, and what to do about it. */
export function Trouble({ what, why, action, children }: { what: string; why: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2.5 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2" role="alert" data-testid="trouble">
      <Unplug size={16} className="shrink-0 text-danger" />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] text-muted wrap-anywhere selectable">
          <span className="font-semibold text-fg">{what}</span> {why.charAt(0).toUpperCase() + why.slice(1)}
        </p>
        {children}
      </div>
      {action}
    </div>
  );
}

export function CouldNotRun({ routine, action }: { routine: RoutineInfo; action?: ReactNode }) {
  return <Trouble what={`${routine.spec.name} could not run.`} why={routine.error ?? ""} action={action} />;
}
