// The Board tab (docs/adr/workspace-board.md): the board the workspace's agents keep, its steps in
// order then its note, as the session last read it, live through `board_updated`. The user ticks,
// edits, adds, reorders and removes steps, and edits the note (replaced whole at the version read),
// each change through `board.update`; the tab then shows the board it answers. Read-only while the
// workspace is not ready (archived, being created) or its machine does not answer.

import type { BoardOp, BoardStep, BoardStepStatus, WorkspaceInfo } from "@chauffeur/protocol";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Circle,
  CircleCheck,
  CircleDot,
  CircleSlash,
  Ellipsis,
  GripVertical,
  ListChecks,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { boardLock, dropSide, editOp, moveOp, type NoteDraft, noteUnchanged, plannedText, refusalText, refusedNote, tickOp } from "@/lib/board";
import { whenText } from "@/lib/routines";
import { errorMessage } from "@/lib/rpc";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { ContextMenu } from "./ContextMenu";
import { FileLinkContext } from "./FileLinks";
import { ImageSourceContext, Markdown } from "./Markdown";
import { Button, cx, EmptyState, IconButton, inputClass, Spinner } from "./ui";
import { useImageSource } from "./useImageSource";
import { useWorkspaceFileLinker } from "./WorkspaceFileLinker";

// A step in progress or blocked is also named in words, in `wordColor`: they are the ones to look at.
const STATUS: Record<BoardStepStatus, { label: string; icon: ReactNode; wordColor?: string }> = {
  pending: { label: "Pending", icon: <Circle size={14} className="text-faint" /> },
  in_progress: { label: "In progress", icon: <CircleDot size={14} className="text-working" />, wordColor: "text-working" },
  done: { label: "Done", icon: <CircleCheck size={14} className="text-success" /> },
  blocked: { label: "Blocked", icon: <CircleSlash size={14} className="text-attention" />, wordColor: "text-attention" },
};

/** Where a refusal of Add step is shown; a step's is shown by its id. */
const ADD = "add";

/**
 * Sends one gesture's operations; refused, says `what` failed by the step `at` and resolves false.
 * `focusAfter` is the control the focus goes to once the board is shown again, if it was lost.
 */
type Change = (at: string, what: string, ops: BoardOp[], focusAfter?: string) => Promise<boolean>;

/** A key that confirms an input method's text (WebKit says so with keyCode 229) is not the user's. */
const composing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;

export function BoardPanel({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const load = useWorkspaceSelector(session, (s) => s.board);
  const relay = useWorkspaceSelector(session, (s) => s.relay);
  // Files the note names open in the Files tab, as in a chat.
  const linker = useWorkspaceFileLinker(workspace.id, workspace.path, { from: "board" });
  const imageSource = useImageSource(workspace.id, null);
  const draft = useSyncExternalStore(session.subscribe, () => session.noteDraft);
  // Where the focus goes once the note's editor opens, closes or is refused: never when the tab only shows again.
  const noteFocus = useRef<"field" | "opener" | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = noteFocus.current === "field" ? field.current : noteFocus.current === "opener" ? opener.current : null;
    noteFocus.current = null;
    target?.focus();
  }, [draft]);
  const [adding, setAdding] = useState(false);
  const [refusal, setRefusal] = useState<{ at: string; message: string } | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  // A moved or removed row loses the focus: it goes to this control once the board is shown again.
  const focusAfter = useRef<string | null>(null);
  useLayoutEffect(() => {
    const selector = focusAfter.current;
    focusAfter.current = null;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (selector && lost) panel.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [load]);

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
        {/* A refused change reads the board again: when that fails too, why it was refused still shows. */}
        {refusal && <Refusal message={refusal.message} />}
        <p className="selectable">{load.message}</p>
        <Button size="sm" className="mt-3" onClick={() => session.readBoard()}>
          Try again
        </Button>
      </EmptyState>
    );
  }
  const { steps, note } = load.board;
  const lock = boardLock(workspace.state, !!workspace.moved_to && relay?.connected === false);
  const change: Change = async (at, what, ops, focus) => {
    setRefusal(null);
    focusAfter.current = focus ?? null;
    try {
      await session.updateBoard(ops);
      return true;
    } catch (error) {
      focusAfter.current = null;
      setRefusal({ at, message: refusalText(what, errorMessage(error)) });
      return false;
    }
  };
  const refusalAt = (at: string) => (refusal?.at === at ? refusal.message : null);
  const dismiss = (at: string) => setRefusal((current) => (current?.at === at ? null : current));
  const edit = () => {
    noteFocus.current = "field";
    session.setNoteDraft({ text: note.text, version: note.version, changed: null, error: null, saving: false });
  };
  const closeNote = () => {
    noteFocus.current = "opener";
    session.setNoteDraft(null);
  };
  // The session's draft, not this tab's: the tab may be hidden and shown again meanwhile.
  const saveNote = async (sent: NoteDraft) => {
    session.setNoteDraft({ ...sent, saving: true });
    try {
      await session.updateBoard([{ op: "set_note", text: sent.text, version: sent.version }]);
      closeNote();
    } catch (error) {
      noteFocus.current = "field";
      session.setNoteDraft(refusedNote(sent, error));
    }
  };
  const hasNote = !!note.text.trim();
  const editButton = (variant: "secondary" | "ghost") => (
    <Button ref={opener} variant={variant} size="sm" onClick={edit} data-testid="note-edit">
      {hasNote ? <Pencil size={12} /> : <Plus size={12} />} {hasNote ? "Edit" : "Add a note"}
    </Button>
  );
  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };
  // A refused change of a step no longer on the board: said above them.
  const gone = refusal && refusal.at !== ADD && !steps.some((step) => step.id === refusal.at) ? refusal.message : null;
  const empty = steps.length === 0 && !hasNote && !draft;
  const now = new Date();
  return (
    <FileLinkContext.Provider value={linker}>
    <ImageSourceContext.Provider value={imageSource}>
      <div ref={panel} className="h-full overflow-y-auto" data-testid="board-panel">
        <div className="mx-auto flex min-h-full max-w-3xl flex-col gap-5 px-4 py-4">
          {lock && (
            <p className="text-[12px] text-muted" data-testid="board-locked">
              {lock}
            </p>
          )}
          {gone && <Refusal message={gone} />}
          {/* Add step keeps its place in the tree whether the board is empty or not, its field open. */}
          {(empty || steps.length > 0 || !lock) && (
            <section aria-label="Steps" className={cx("flex gap-1", empty ? "flex-1 flex-wrap content-center justify-center gap-x-2" : "flex-col")}>
              {empty && (
                <div className="basis-full">
                  <EmptyState icon={<ListChecks size={22} />} title="No board yet: the agent starts one when the work spans several steps." />
                </div>
              )}
              {steps.length > 0 && (
                <ol className="flex flex-col">
                  {steps.map((step, index) => (
                    <StepRow
                      key={step.id}
                      step={step}
                      index={index}
                      steps={steps}
                      now={now}
                      editable={!lock}
                      refusal={refusalAt(step.id)}
                      onDismiss={() => dismiss(step.id)}
                      change={change}
                      drag={{
                        active: dragged !== null,
                        dragged: dragged === step.id,
                        over: over === step.id ? dropSide(steps, dragged, step.id) : null,
                        start: () => setDragged(step.id),
                        enter: () => setOver(step.id),
                        drop: () => {
                          const op = dragged ? moveOp(steps, dragged, index) : null;
                          endDrag();
                          if (dragged && op) void change(dragged, "Could not move the step", [op]);
                        },
                        end: endDrag,
                      }}
                    />
                  ))}
                </ol>
              )}
              {!lock && (
                <AddStep
                  inList={!empty}
                  adding={adding}
                  refusal={refusalAt(ADD)}
                  onOpen={() => setAdding(true)}
                  onClose={() => {
                    setAdding(false);
                    dismiss(ADD);
                  }}
                  onAdd={(text) => change(ADD, "Could not add the step", [{ op: "add", text }])}
                />
              )}
              {empty && !lock && <div className="-mt-5">{editButton("secondary")}</div>}
            </section>
          )}
          {draft ? (
            <NoteEditor
              draft={draft}
              unchanged={noteUnchanged(draft, note)}
              field={field}
              onChange={(text) => session.setNoteDraft({ ...draft, text })}
              onSave={() => void saveNote(draft)}
              onCancel={closeNote}
              divided={steps.length > 0}
              locked={!!lock}
            />
          ) : hasNote ? (
            <section aria-label="Note" className={cx(steps.length > 0 && "border-t border-line pt-4")}>
              <NoteHeading>{!lock && editButton("ghost")}</NoteHeading>
              <Markdown text={note.text} />
            </section>
          ) : (
            !empty && !lock && <div>{editButton("ghost")}</div>
          )}
        </div>
      </div>
    </ImageSourceContext.Provider>
    </FileLinkContext.Provider>
  );
}

type StepDrag = {
  /** A step of this board is being dragged: only then does a row take a drop. */
  active: boolean;
  dragged: boolean;
  /** Where the dragged step would land, shown on the row it is over. */
  over: "above" | "below" | null;
  start: () => void;
  enter: () => void;
  drop: () => void;
  end: () => void;
};

function StepRow({ step, index, steps, now, editable, refusal, onDismiss, change, drag }: {
  step: BoardStep;
  index: number;
  steps: BoardStep[];
  now: Date;
  editable: boolean;
  refusal: string | null;
  onDismiss: () => void;
  change: Change;
  drag: StepDrag;
}) {
  const [opened, setEditing] = useState(false);
  // An editor left open while the workspace was archived goes with the rest.
  const editing = opened && editable;
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  // The editor closed, the focus goes back to the step's text it replaced.
  const text = useRef<HTMLButtonElement>(null);
  useFocusOnClose(editing, text);
  const status = STATUS[step.status];
  const dates = [
    step.planned_on && `Planned ${plannedText(step.planned_on, now)}`,
    step.status === "done" && step.done_at && `Done ${whenText(step.done_at, now)}`,
  ].filter(Boolean);
  const menuOf = (id: string) => `[data-step="${id}"] [data-step-menu]`;
  const setStatus = (value: BoardStepStatus) =>
    void change(step.id, "Could not change the step's status", [{ op: "set_status", id: step.id, status: value }]);
  const move = (to: number) => {
    const op = moveOp(steps, step.id, to);
    if (op) void change(step.id, "Could not move the step", [op], menuOf(step.id));
  };
  // The focus goes to the step taking its place, else the one before, else Add step.
  const neighbour = steps[index + 1] ?? steps[index - 1];
  const remove = () =>
    void change(step.id, "Could not delete the step", [{ op: "remove", id: step.id }], neighbour ? menuOf(neighbour.id) : '[data-testid="board-add-step"]');
  const close = () => {
    setEditing(false);
    onDismiss();
  };
  return (
    <li
      className={cx(
        "group relative flex items-start gap-2.5 border-y border-transparent py-1.5",
        drag.dragged && "opacity-50",
        drag.over === "above" && "border-t-accent",
        drag.over === "below" && "border-b-accent",
      )}
      data-step={step.id}
      data-status={step.status}
      draggable={editable && !editing}
      onDragStart={(event: DragEvent) => {
        // Text dragged out of the editor's field is not the step.
        if (event.target !== event.currentTarget) return;
        event.dataTransfer?.setData("text/plain", step.text);
        drag.start();
      }}
      onDragEnter={() => {
        if (drag.active) drag.enter();
      }}
      onDragOver={(event: DragEvent) => {
        if (drag.active) event.preventDefault();
      }}
      onDrop={(event: DragEvent) => {
        if (!drag.active) return;
        event.preventDefault();
        drag.drop();
      }}
      onDragEnd={drag.end}
    >
      {editable && !editing && (
        <GripVertical size={12} aria-hidden className="absolute -left-3.5 top-[11px] cursor-grab text-faint opacity-0 group-hover:opacity-100" />
      )}
      {editable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={step.status === "done"}
          aria-label={step.text}
          title={step.status === "done" ? "Mark pending" : "Mark done"}
          className={cx("-mx-[5px] inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-hover", editing ? "mt-0.5" : "-my-0.5")}
          onClick={() => void change(step.id, "Could not change the step's status", [tickOp(step)])}
        >
          {status.icon}
        </button>
      ) : (
        <span className="mt-[3px] shrink-0" title={status.label}>
          {status.icon}
        </span>
      )}
      <span className="sr-only">{status.label}: </span>
      <div className="min-w-0 flex-1">
        {editing ? (
          <StepEditor step={step} onSave={(op) => change(step.id, "Could not save the step", [op])} onClose={close} />
        ) : editable ? (
          <button
            ref={text}
            type="button"
            data-step-text
            title="Edit the step"
            className={cx("block w-full cursor-text break-words text-left text-[13px] leading-5", step.status === "done" ? "text-muted" : "text-fg")}
            onClick={() => setEditing(true)}
          >
            {step.text}
          </button>
        ) : (
          <div className={cx("break-words text-[13px] leading-5 selectable", step.status === "done" ? "text-muted" : "text-fg")}>
            {step.text}
          </div>
        )}
        {!editing && (status.wordColor || dates.length > 0) && (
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
        {refusal && <Refusal message={refusal} />}
      </div>
      {editable && (
        <IconButton
          title="Step actions"
          data-step-menu
          aria-haspopup="menu"
          aria-expanded={!!menu}
          className={cx("-my-0.5 shrink-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100", menu && "opacity-100")}
          onClick={(event) => setMenu(menu ? null : event.currentTarget)}
        >
          <Ellipsis size={14} />
        </IconButton>
      )}
      {editable && menu && (
        <ContextMenu
          x={0}
          y={0}
          anchor={menu}
          label={`Actions for ${step.text}`}
          onClose={() => setMenu(null)}
          items={[
            ...(Object.keys(STATUS) as BoardStepStatus[]).map((value) => ({
              label: STATUS[value].label,
              icon: STATUS[value].icon,
              current: value === step.status,
              onSelect: () => {
                if (value !== step.status) setStatus(value);
              },
            })),
            "separator" as const,
            { label: "Edit", icon: <Pencil size={14} />, onSelect: () => setEditing(true) },
            { label: "Move up", icon: <ArrowUp size={14} />, disabled: index === 0, onSelect: () => move(index - 1) },
            { label: "Move down", icon: <ArrowDown size={14} />, disabled: index === steps.length - 1, onSelect: () => move(index + 1) },
            "separator" as const,
            { label: "Delete", icon: <Trash2 size={14} />, danger: true, onSelect: remove },
          ]}
        />
      )}
    </li>
  );
}

/**
 * The step's text and planned day, in place: Enter saves, Escape cancels; refused, it stays open.
 * What it saves is what the user changed from the step as it opened on, so that an agent's change
 * made meanwhile to the other field is kept.
 */
function StepEditor({ step, onSave, onClose }: { step: BoardStep; onSave: (op: BoardOp) => Promise<boolean>; onClose: () => void }) {
  const [opened] = useState(step);
  const [text, setText] = useState(step.text);
  const [day, setDay] = useState(step.planned_on ?? "");
  const [saving, setSaving] = useState(false);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const dayInput = useRef<HTMLInputElement>(null);
  // One line that wraps: the field grows with it, so that a long step reads whole at 320 px.
  useLayoutEffect(() => {
    const field = textInput.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  }, [text]);
  // While its Save is on its way the editor is read as it was sent: nothing typed meanwhile is lost.
  const save = async () => {
    if (saving) return;
    // A day half typed reads as none: it would clear the planned day.
    if (dayInput.current?.validity.badInput) return dayInput.current.focus();
    const op = editOp(opened, text, day);
    if (!op) return onClose();
    setSaving(true);
    const saved = await onSave(op);
    setSaving(false);
    if (saved) onClose();
    else textInput.current?.focus();
  };
  const onEnter = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || composing(event)) return;
    event.preventDefault();
    void save();
  };
  return (
    <div
      className="flex flex-col gap-1.5"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || composing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onClose();
      }}
    >
      <textarea
        ref={textInput}
        aria-label="Step text"
        rows={1}
        className={cx(inputClass, "block resize-none py-1 leading-5")}
        value={text}
        readOnly={saving}
        autoFocus
        onChange={(event) => setText(event.target.value.replace(/[\r\n]+/g, " "))}
        onKeyDown={onEnter}
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex items-center gap-1.5 text-[12px] text-muted">
          Planned
          <span className="w-36">
            <input
              ref={dayInput}
              type="date"
              aria-label="Planned day"
              className={inputClass}
              value={day}
              readOnly={saving}
              onChange={(event) => setDay(event.target.value)}
              onKeyDown={onEnter}
            />
          </span>
        </label>
        {day && (
          <IconButton
            title="Clear the planned day"
            disabled={saving}
            onClick={() => {
              setDay("");
              dayInput.current?.focus();
            }}
          >
            <X size={13} />
          </IconButton>
        )}
        <div className="ml-auto flex gap-1.5">
          <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Add step: a field that adds each step typed at the end and stays open for the next one; Escape,
 * or leaving it empty, closes it. Refused, the text comes back unless another was typed meanwhile.
 */
function AddStep({ inList, adding, refusal, onOpen, onClose, onAdd }: {
  /** Below the steps, its icon in line with theirs; else under the empty board's sentence, close to it. */
  inList: boolean;
  adding: boolean;
  refusal: string | null;
  onOpen: () => void;
  onClose: () => void;
  onAdd: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  useFocusOnClose(adding, button);
  if (!adding) {
    return (
      <div className={cx(!inList && "-mt-5")}>
        <Button ref={button} size="sm" variant={inList ? "ghost" : "secondary"} className={cx(inList && "-ml-2")} data-testid="board-add-step" onClick={onOpen}>
          <Plus size={13} /> Add step
        </Button>
        {/* Closed while its add was on its way: the refusal still shows, its text back in the field. */}
        {refusal && <Refusal message={refusal} />}
      </div>
    );
  }
  const add = async () => {
    const sent = text;
    if (!sent.trim()) return;
    setText("");
    if (!(await onAdd(sent))) setText((typed) => typed || sent);
  };
  return (
    <div className={cx("flex flex-col gap-1", !inList && "-mt-5 w-72 max-w-full")}>
      <label className="flex items-center gap-2">
        <span className="shrink-0 text-[12px] text-muted">New step</span>
        <input
          aria-label="New step"
          placeholder="Enter adds it, Esc closes"
          className={inputClass}
          value={text}
          autoFocus
          onChange={(event) => setText(event.target.value)}
          onBlur={() => {
            if (!text.trim()) onClose();
          }}
          onKeyDown={(event) => {
            if (composing(event)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === "Enter") {
              event.preventDefault();
              void add();
            }
          }}
        />
      </label>
      {refusal && <Refusal message={refusal} />}
    </div>
  );
}

/** Once `open` turns false (an editor or a field closed), the focus goes to `target`. */
function useFocusOnClose(open: boolean, target: RefObject<HTMLElement | null>) {
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) target.current?.focus();
    wasOpen.current = open;
  }, [open, target]);
}

function Refusal({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-0.5 text-[11.5px] text-danger selectable">
      {message}
    </p>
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
 * The note's markdown being edited; Save is offered once the text differs from the note. Locked
 * (the workspace archived or its machine gone meanwhile), the text stays to be read or copied.
 */
function NoteEditor({
  draft,
  unchanged,
  field,
  onChange,
  onSave,
  onCancel,
  divided,
  locked,
}: {
  draft: NoteDraft;
  unchanged: boolean;
  field: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  divided: boolean;
  locked: boolean;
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
        readOnly={draft.saving || locked}
        value={draft.text}
        placeholder="Context, decisions, links: markdown"
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[200px] w-full resize-y rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-fg outline-none placeholder:text-faint focus:border-accent/60"
        data-testid="note-text"
      />
      {draft.error && (
        <p role="alert" className="selectable text-[12px] text-danger" data-testid="note-error">
          {refusalText("Could not save the note", draft.error)}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={draft.saving} onClick={onCancel} data-testid="note-cancel">
          Cancel
        </Button>
        <Button variant="primary" size="sm" busy={draft.saving} disabled={unchanged || locked} onClick={onSave} data-testid="note-save">
          Save
        </Button>
      </div>
    </section>
  );
}
