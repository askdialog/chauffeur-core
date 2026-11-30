// The Board tab (docs/adr/workspace-board.md): the board the workspace's agents keep, its steps in
// order then its note, as the session last read it, live through `board_updated`. The user edits
// the note, replaced whole at the version read; the steps are read-only here.

import type { BoardStep, BoardStepStatus, WorkspaceInfo } from "@chauffeur/protocol";
import { AlertTriangle, Circle, CircleCheck, CircleDot, CircleSlash, ListChecks, Pencil, Plus } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useSyncExternalStore } from "react";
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
  const draft = useSyncExternalStore(session.subscribe, () => session.noteDraft);
  // Where the focus goes once the editor opens, closes or is refused: never when the tab only shows again.
  const focus = useRef<"field" | "opener" | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focus.current === "field" ? field.current : focus.current === "opener" ? opener.current : null;
    focus.current = null;
    target?.focus();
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
  const edit = () => {
    focus.current = "field";
    session.setNoteDraft({ text: note.text, version: note.version, changed: null, error: null, saving: false });
  };
  const close = () => {
    focus.current = "opener";
    session.setNoteDraft(null);
  };
  // The session's draft, not this tab's: the tab may be hidden and shown again meanwhile.
  const save = async (sent: NoteDraft) => {
    session.setNoteDraft({ ...sent, saving: true });
    try {
      await session.updateBoard([{ op: "set_note", text: sent.text, version: sent.version }]);
      close();
    } catch (error) {
      focus.current = "field";
      session.setNoteDraft(refusedNote(sent, error));
    }
  };
  // The daemon changes only a ready workspace's board: an archived one's is kept as it was.
  const editable = workspace.state === "ready";
  const editButton = (variant: "secondary" | "ghost") => (
    <Button ref={opener} variant={variant} size="sm" onClick={edit} data-testid="note-edit">
      {note.text.trim() ? <Pencil size={12} /> : <Plus size={12} />} {note.text.trim() ? "Edit" : "Add a note"}
    </Button>
  );
  if (steps.length === 0 && !note.text.trim() && !draft) {
    return (
      <EmptyState icon={<ListChecks size={22} />} title="No board yet: the agent starts one when the work spans several steps.">
        {editable && <div className="mt-1">{editButton("secondary")}</div>}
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
            <NoteEditor
              draft={draft}
              unchanged={draft.text === (draft.changed && draft.changed.version > note.version ? draft.changed : note).text}
              field={field}
              onChange={(text) => session.setNoteDraft({ ...draft, text })}
              onSave={() => void save(draft)}
              onCancel={close}
              divided={steps.length > 0}
            />
          ) : note.text.trim() ? (
            <section aria-label="Note" className={cx(steps.length > 0 && "border-t border-line pt-4")}>
              <NoteHeading>{editable && editButton("ghost")}</NoteHeading>
              <Markdown text={note.text} />
            </section>
          ) : (
            editable && <div>{editButton("ghost")}</div>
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

/** The note's markdown being edited; Save is offered once the text differs from the note. */
function NoteEditor({
  draft,
  unchanged,
  field,
  onChange,
  onSave,
  onCancel,
  divided,
}: {
  draft: NoteDraft;
  unchanged: boolean;
  field: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  divided: boolean;
}) {
  const heading = useId();
  return (
    <section aria-label="Note" className={cx("flex flex-col gap-2", divided && "border-t border-line pt-4")}>
      <NoteHeading id={heading} />
      {draft.changed && (
        <div className="rounded-md border border-attention/40 p-3" data-testid="note-changed">
          <p role="alert" className="text-[12px] text-attention">
            The note changed while you were editing it. It now reads as below; Save again replaces it with your text.
          </p>
          <div className="mt-2 max-h-40 overflow-y-auto border-t border-line pt-2">
            {draft.changed.text.trim() ? <Markdown text={draft.changed.text} /> : <p className="text-[12px] text-muted">It is now empty.</p>}
          </div>
        </div>
      )}
      <textarea
        ref={field}
        aria-labelledby={heading}
        spellCheck={false}
        readOnly={draft.saving}
        value={draft.text}
        placeholder="Context, decisions, links: markdown"
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[200px] w-full resize-y rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-accent/60"
        data-testid="note-text"
      />
      {draft.error && (
        <p role="alert" className="selectable text-[12px] text-danger" data-testid="note-error">
          Could not save the note: {draft.error}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={draft.saving} onClick={onCancel} data-testid="note-cancel">
          Cancel
        </Button>
        <Button variant="primary" size="sm" busy={draft.saving} disabled={unchanged} onClick={onSave} data-testid="note-save">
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
