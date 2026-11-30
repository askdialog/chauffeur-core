// The Board tab (docs/adr/workspace-board.md): the board the workspace's agents keep, its steps in
// order then its note, as the session last read it, live through `board_updated`. Read-only: the
// user does not edit it here yet.

import type { BoardStep, BoardStepStatus, WorkspaceInfo } from "@chauffeur/protocol";
import { AlertTriangle, Circle, CircleCheck, CircleDot, CircleSlash, ListChecks } from "lucide-react";
import type { ReactNode } from "react";
import { plannedText } from "@/lib/board";
import { whenText } from "@/lib/routines";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { FileLinkContext } from "./FileLinks";
import { Markdown } from "./Markdown";
import { Button, cx, EmptyState, Spinner } from "./ui";
import { useWorkspaceFileLinker } from "./WorkspaceFileLinker";

// A step in progress or blocked is also named in words, in `wordColor`: they are the ones to look at.
const STATUS: Record<BoardStepStatus, { label: string; icon: ReactNode; wordColor?: string }> = {
  pending: { label: "Pending", icon: <Circle size={14} className="text-faint" /> },
  in_progress: { label: "In progress", icon: <CircleDot size={14} className="text-working" />, wordColor: "text-working" },
  done: { label: "Done", icon: <CircleCheck size={14} className="text-success" /> },
  blocked: { label: "Blocked", icon: <CircleSlash size={14} className="text-attention" />, wordColor: "text-attention" },
};

export function BoardPanel({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const load = useWorkspaceSelector(session, (s) => s.board);
  // Files the note names open in the Files tab, as in a chat.
  const linker = useWorkspaceFileLinker(workspace.id, workspace.path);

  if (load.status === "loading") {
    return (
      <div className="flex h-full items-center justify-center text-faint" data-testid="board-loading">
        <Spinner />
      </div>
    );
  }
  if (load.status === "error") {
    return (
      <EmptyState icon={<AlertTriangle size={22} />} title="Could not read the board">
        <p className="selectable">{load.message}</p>
        <Button size="sm" className="mt-3" onClick={() => session.readBoard()}>
          Try again
        </Button>
      </EmptyState>
    );
  }
  const { steps, note } = load.board;
  if (steps.length === 0 && !note.text.trim()) {
    return (
      <EmptyState icon={<ListChecks size={22} />} title="No board yet: the agent starts one when the work spans several steps." />
    );
  }
  const now = new Date();
  return (
    <FileLinkContext.Provider value={linker}>
      <div className="h-full overflow-y-auto" data-testid="board-panel">
        <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-4">
          {steps.length > 0 && (
            <section aria-label="Steps">
              <ol className="flex flex-col">
                {steps.map((step) => (
                  <StepRow key={step.id} step={step} now={now} />
                ))}
              </ol>
            </section>
          )}
          {note.text.trim() && (
            <section aria-label="Note" className={cx(steps.length > 0 && "border-t border-line pt-4")}>
              <Markdown text={note.text} />
            </section>
          )}
        </div>
      </div>
    </FileLinkContext.Provider>
  );
}

function StepRow({ step, now }: { step: BoardStep; now: Date }) {
  const status = STATUS[step.status];
  const dates = [
    step.planned_on && `Planned ${plannedText(step.planned_on, now)}`,
    step.status === "done" && step.done_at && `Done ${whenText(step.done_at, now)}`,
  ].filter(Boolean);
  return (
    <li className="flex items-start gap-2.5 py-1.5" data-step={step.id} data-status={step.status}>
      <span className="mt-[3px] shrink-0" title={status.label}>
        {status.icon}
        <span className="sr-only">{status.label}: </span>
      </span>
      <div className="min-w-0 flex-1">
        <div className={cx("break-words text-[13px] leading-5 selectable", step.status === "done" ? "text-muted" : "text-fg")}>
          {step.text}
        </div>
        {(status.wordColor || dates.length > 0) && (
          <div className="text-[11.5px] text-muted">
            {status.wordColor && (
              <span className={status.wordColor} aria-hidden>
                {status.label}
                {dates.length > 0 && " · "}
              </span>
            )}
            {dates.join(" · ")}
          </div>
        )}
      </div>
    </li>
  );
}
