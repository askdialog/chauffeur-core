// The Board tab (docs/adr/workspace-board.md): the board the workspace's agents keep, its steps in
// order then its note, as the session last read it, live through `board_updated`. The user edits
// the note, replaced whole at the version read; the steps are read-only here.

import type { BoardStep, BoardStepStatus, WorkspaceInfo } from "@chauffeur/protocol";
import { AlertTriangle, Circle, CircleCheck, CircleDot, CircleSlash, ListChecks, Pencil, Plus } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { type NoteDraft, plannedText, refusedNote } from "@/lib/board";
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
  const [draft, showDraft] = useState(session.noteDraft);
  const setDraft = (next: NoteDraft | null) => {
    session.noteDraft = next;
    showDraft(next);
  };
  // Edit, or Add a note, takes the focus back once the editor closes.
  const opener = useRef<HTMLButtonElement>(null);
  const closed = useRef(false);
  useEffect(() => {
    if (draft || !closed.current) return;
    closed.current = false;
    opener.current?.focus();
  }, [draft]);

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
  // The daemon changes only a ready workspace's board: an archived one's is kept as it was.
  const edit = workspace.state === "ready" ? () => setDraft({ text: note.text, version: note.version, changed: null, error: null }) : null;
  const close = () => {
    closed.current = true;
    setDraft(null);
  };
  if (steps.length === 0 && !note.text.trim() && !draft) {
    return (
      <EmptyState icon={<ListChecks size={22} />} title="No board yet: the agent starts one when the work spans several steps.">
        {edit && (
          <Button ref={opener} size="sm" className="mt-1" onClick={edit} data-testid="note-edit">
            <Plus size={12} /> Add a note
          </Button>
        )}
      </EmptyState>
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
          {draft ? (
            <NoteEditor draft={draft} setDraft={setDraft} close={close} session={session} divided={steps.length > 0} />
          ) : note.text.trim() ? (
            <section aria-label="Note" className={cx(steps.length > 0 && "border-t border-line pt-4")}>
              <NoteHeading>
                {edit && (
                  <Button ref={opener} variant="ghost" size="sm" onClick={edit} data-testid="note-edit">
                    <Pencil size={12} /> Edit
                  </Button>
                )}
              </NoteHeading>
              <Markdown text={note.text} />
            </section>
          ) : (
            edit && (
              <div>
                <Button ref={opener} variant="ghost" size="sm" onClick={edit} data-testid="note-edit">
                  <Plus size={12} /> Add a note
                </Button>
              </div>
            )
          )}
        </div>
      </div>
    </FileLinkContext.Provider>
  );
}

function NoteHeading({ id, children }: { id?: string; children?: ReactNode }) {
  return (
    <div className="mb-2 flex h-6 items-center justify-between gap-2">
      <h3 id={id} className="text-[12px] font-semibold uppercase tracking-wide text-faint">
        Note
      </h3>
      {children}
    </div>
  );
}

/**
 * The note's markdown being edited. A Save refused because the note changed meanwhile shows the
 * note as it now is and takes its version, so that Save again replaces it with the user's text.
 */
function NoteEditor({
  draft,
  setDraft,
  close,
  session,
  divided,
}: {
  draft: NoteDraft;
  setDraft: (draft: NoteDraft) => void;
  close: () => void;
  session: WorkspaceSession;
  divided: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const heading = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const save = async () => {
    setSaving(true);
    try {
      await session.updateBoard([{ op: "set_note", text: draft.text, version: draft.version }]);
      close();
    } catch (error) {
      setDraft(refusedNote(draft, error));
      // Save, disabled while it was on its way, lost the focus.
      field.current?.focus();
    } finally {
      setSaving(false);
    }
  };
  return (
    <section aria-label="Note" className={cx("flex flex-col gap-2", divided && "border-t border-line pt-4")}>
      <NoteHeading id={heading} />
      {draft.changed && (
        <div role="alert" className="rounded-md border border-attention/40 p-3" data-testid="note-changed">
          <p className="text-[12px] text-attention">
            The note changed while you were editing it. It now reads as below; Save again replaces it with your text.
          </p>
          <div className="mt-2 border-t border-line pt-2">
            {draft.changed.text.trim() ? <Markdown text={draft.changed.text} /> : <p className="text-[12px] text-muted">It is now empty.</p>}
          </div>
        </div>
      )}
      <textarea
        ref={field}
        aria-labelledby={heading}
        autoFocus
        spellCheck={false}
        readOnly={saving}
        value={draft.text}
        placeholder="Context, decisions, links: markdown"
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        className="min-h-[200px] w-full resize-y rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-accent/60"
        data-testid="note-text"
      />
      {draft.error && (
        <p role="alert" className="selectable text-[12px] text-danger" data-testid="note-error">
          Could not save the note: {draft.error}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={saving} onClick={close} data-testid="note-cancel">
          Cancel
        </Button>
        <Button variant="primary" size="sm" busy={saving} onClick={() => void save()} data-testid="note-save">
          Save
        </Button>
      </div>
    </section>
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
