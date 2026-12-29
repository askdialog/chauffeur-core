// The board's steps in the Tasks view (docs/adr/workspace-board.md): those to come, in the board's order,
// which the user ticks, edits, adds, reorders and removes, each change through `board.update`; and the
// row of one, which the steps done keep. The view then shows the board the daemon answers.

import type { BoardOp, BoardStep, BoardStepStatus } from "@chauffeur/protocol";
import { ArrowDown, ArrowUp, Circle, CircleCheck, CircleDot, CircleSlash, Ellipsis, GripVertical, Pencil, Plus, Trash2, X } from "lucide-react";
import { type DragEvent, type KeyboardEvent, type ReactNode, type RefObject, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type BoardLoad, draftFields, dropSide, meanwhile, moveOp, plannedText, refusalText, saveOp, tickOp, typeInto } from "@/lib/board";
import { whenText } from "@/lib/routines";
import { errorMessage } from "@/lib/rpc";
import type { WorkspaceSession } from "@/state/session";
import { ContextMenu } from "../ContextMenu";
import { Button, cx, IconButton, inputClass, proseFieldProps } from "../ui";

// A step in progress or blocked is also named in words, in `wordColor`: they are the ones to look at.
const STATUS: Record<BoardStepStatus, { label: string; icon: ReactNode; wordColor?: string }> = {
  pending: { label: "Pending", icon: <Circle size={14} className="text-faint" /> },
  in_progress: { label: "In progress", icon: <CircleDot size={14} className="text-working" />, wordColor: "text-working" },
  done: { label: "Done", icon: <CircleCheck size={14} className="text-success" /> },
  blocked: { label: "Blocked", icon: <CircleSlash size={14} className="text-attention" />, wordColor: "text-attention" },
};

/** Where a refusal of Add step is shown; a step's is shown by its id. */
const ADD = "add";
const ADD_STEP = '[data-testid="board-add-step"]';

/**
 * Sends one gesture's operations; refused, says `what` failed by the step `at` and resolves false.
 * `focusAfter` is the control the focus goes to once the board is shown again, if it was lost.
 */
type Change = (at: string, what: string, ops: BoardOp[], focusAfter?: string) => Promise<boolean>;

/** Changing the board from the view `root`: its steps as they are, how, and why the last change was refused, by the step it was of. */
export type BoardChange = {
  session: WorkspaceSession;
  steps: BoardStep[];
  change: Change;
  refusal: { at: string; message: string } | null;
  dismiss: (at: string) => void;
};

const NO_STEPS: BoardStep[] = [];

export function useBoardChange(session: WorkspaceSession, load: BoardLoad, root: RefObject<HTMLElement | null>): BoardChange {
  const [refusal, setRefusal] = useState<BoardChange["refusal"]>(null);
  // A moved or removed row loses the focus: it goes to this control once the board is shown again.
  const focusAfter = useRef<string | null>(null);
  useLayoutEffect(() => {
    const selector = focusAfter.current;
    focusAfter.current = null;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (selector && lost) root.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [load, root]);
  const change = useCallback<Change>(
    async (at, what, ops, focus) => {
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
    },
    [session],
  );
  const dismiss = useCallback((at: string) => setRefusal((current) => (current?.at === at ? null : current)), []);
  return { session, steps: load.status === "ready" ? load.board.steps : NO_STEPS, change, refusal, dismiss };
}

/**
 * The steps not done, `next`, in their order on the board, and Add step below them. Add step keeps its
 * place in the tree whether there are steps or not, its field open.
 */
export function NextSteps({ next, editable, board, alone, onAdding }: {
  next: BoardStep[];
  editable: boolean;
  board: BoardChange;
  /** The view is empty: Add step is what it offers, under its sentence. */
  alone: boolean;
  /** Add step was opened: the steps it adds are to be seen. */
  onAdding: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };
  return (
    <>
      {next.length > 0 && (
        <ol className="flex flex-col pl-4">
          {next.map((step, index) => (
            <StepRow
              key={step.id}
              step={step}
              editable={editable}
              board={board}
              place={{
                above: next[index - 1],
                below: next[index + 1],
                dragging: dragged !== null,
                dragged: dragged === step.id,
                over: over === step.id ? dropSide(board.steps, dragged, step.id) : null,
                start: () => setDragged(step.id),
                enter: () => setOver(step.id),
                drop: () => {
                  const op = dragged ? moveOp(board.steps, dragged, step.id) : null;
                  endDrag();
                  if (dragged && op) void board.change(dragged, "Could not move the step", [op]);
                },
                end: endDrag,
              }}
            />
          ))}
        </ol>
      )}
      {editable && (
        <div className={cx(next.length > 0 && "pl-4")}>
          <AddStep
            inList={!alone}
            adding={adding}
            refusal={board.refusal?.at === ADD ? board.refusal.message : null}
            onOpen={() => {
              setAdding(true);
              onAdding();
            }}
            onClose={() => {
              setAdding(false);
              board.dismiss(ADD);
            }}
            onAdd={(text) => board.change(ADD, "Could not add the step", [{ op: "add", text }])}
          />
        </div>
      )}
    </>
  );
}

/** Why a change was refused when its step has left the board, so that no row says it. */
export function strayRefusal({ refusal, steps }: BoardChange): string | null {
  return refusal && refusal.at !== ADD && !steps.some((step) => step.id === refusal.at) ? refusal.message : null;
}

/** A key that confirms an input method's text (WebKit says so with keyCode 229) is not the user's. */
const composing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;

/** A step's place in a list in the board's order, where it can be moved. */
type StepPlace = {
  above: BoardStep | undefined;
  below: BoardStep | undefined;
  /** A step of this list is being dragged: only then does a row take a drop. */
  dragging: boolean;
  dragged: boolean;
  /** Where the dragged step would land, shown on the row it is over. */
  over: "above" | "below" | null;
  start: () => void;
  enter: () => void;
  drop: () => void;
  end: () => void;
};

/** A step: its status, its text and its dates, each changed in place. Without a `place`, it does not move. */
export function StepRow({ step, editable, board, place }: { step: BoardStep; editable: boolean; board: BoardChange; place?: StepPlace }) {
  const { change, session } = board;
  const refusal = board.refusal?.at === step.id ? board.refusal.message : null;
  // An editor left open while the workspace was archived goes with the rest.
  const editing = useSyncExternalStore(session.subscribe, () => step.id in session.stepDrafts) && editable;
  // Removed while it is edited, it only stays for what is typed in it.
  const changeable = editable && board.steps.some(({ id }) => id === step.id);
  // The editor takes the focus as it is opened, not as it shows again with the view or its group.
  const opening = useRef(false);
  const edit = () => {
    opening.current = true;
    const place = board.steps.findIndex(({ id }) => id === step.id);
    session.setStepDraft(step.id, { from: { step, place }, typed: {}, saving: false, error: null });
  };
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  // The editor closed, the focus goes back to the step's text it replaced.
  const text = useRef<HTMLButtonElement>(null);
  useFocusOnClose(editing, text);
  const status = STATUS[step.status];
  const now = new Date();
  const dates = [
    step.planned_on && `Planned ${plannedText(step.planned_on, now)}`,
    step.status === "done" && step.done_at && `Done ${whenText(step.done_at, now)}`,
  ].filter(Boolean);
  const menuOf = (id: string) => `[data-step="${id}"] [data-step-menu]`;
  // Leaving the list, the focus goes to the step taking its place, else the one before, else Add step.
  const neighbour = place?.below ?? place?.above;
  const next = neighbour ? menuOf(neighbour.id) : place && ADD_STEP;
  const setStatus = (op: BoardOp) => void change(step.id, "Could not change the step's status", [op], next);
  const move = (past: BoardStep | undefined) => {
    const op = place && past && moveOp(board.steps, step.id, past.id);
    if (op) void change(step.id, "Could not move the step", [op], menuOf(step.id));
  };
  const remove = () => void change(step.id, "Could not delete the step", [{ op: "remove", id: step.id }], next);
  return (
    <li
      className={cx(
        "group relative flex items-start gap-2.5 border-y border-transparent py-1.5",
        place?.dragged && "opacity-50",
        place?.over === "above" && "border-t-accent",
        place?.over === "below" && "border-b-accent",
      )}
      data-step={step.id}
      data-status={step.status}
      draggable={!!place && editable && !editing}
      onDragStart={(event: DragEvent) => {
        // Text dragged out of the editor's field is not the step.
        if (event.target !== event.currentTarget) return;
        event.dataTransfer?.setData("text/plain", step.text);
        place?.start();
      }}
      onDragEnter={() => {
        if (place?.dragging) place.enter();
      }}
      onDragOver={(event: DragEvent) => {
        if (place?.dragging) event.preventDefault();
      }}
      onDrop={(event: DragEvent) => {
        if (!place?.dragging) return;
        event.preventDefault();
        place.drop();
      }}
      onDragEnd={place?.end}
    >
      {place && editable && !editing && (
        <GripVertical size={12} aria-hidden className="absolute -left-3.5 top-[11px] cursor-grab text-faint opacity-0 group-hover:opacity-100" />
      )}
      {changeable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={step.status === "done"}
          aria-label={step.text}
          title={step.status === "done" ? "Mark pending" : "Mark done"}
          className={cx("-mx-[5px] inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-hover", editing ? "mt-0.5" : "-my-0.5")}
          onClick={() => setStatus(tickOp(step))}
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
          <StepEditor step={step} board={board} opening={opening} />
        ) : editable ? (
          <button
            ref={text}
            type="button"
            data-step-text
            title="Edit the step"
            className={cx("block w-full cursor-text break-words text-left text-[13px] leading-5", step.status === "done" ? "text-muted" : "text-fg")}
            onClick={edit}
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
      {changeable && (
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
      {changeable && menu && (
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
                if (value !== step.status) setStatus({ op: "set_status", id: step.id, status: value });
              },
            })),
            "separator" as const,
            { label: "Edit", icon: <Pencil size={14} />, onSelect: edit },
            ...(place
              ? [
                  { label: "Move up", icon: <ArrowUp size={14} />, disabled: !place.above, onSelect: () => move(place.above) },
                  { label: "Move down", icon: <ArrowDown size={14} />, disabled: !place.below, onSelect: () => move(place.below) },
                ]
              : []),
            "separator" as const,
            { label: "Delete", icon: <Trash2 size={14} />, danger: true, onSelect: remove },
          ]}
        />
      )}
    </li>
  );
}

/**
 * The step's text and planned day, in place: Enter saves, Escape cancels; refused, it stays open. What the
 * user types is the session's draft (`stepDrafts`): it stays while the view is hidden or its group folded. A
 * field they left alone follows the step, and is not sent; one another changed meanwhile is told of.
 */
function StepEditor({ step, board, opening }: { step: BoardStep; board: BoardChange; opening: RefObject<boolean> }) {
  const { session, steps } = board;
  const draft = useSyncExternalStore(session.subscribe, () => session.stepDrafts[step.id]);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const dayInput = useRef<HTMLInputElement>(null);
  const { text, day } = draftFields(draft, step);
  const { saving } = draft;
  useLayoutEffect(() => {
    if (opening.current) textInput.current?.focus();
    opening.current = false;
  }, [opening]);
  // One line that wraps: the field grows with it, so that a long step reads whole at 320 px.
  useLayoutEffect(() => {
    const field = textInput.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  }, [text]);
  const type = (field: "text" | "day", now: string) => session.setStepDraft(step.id, typeInto(draft, step, field, now));
  const close = () => session.setStepDraft(step.id, null);
  // While its Save is on its way the editor is read as it was sent: nothing typed meanwhile is lost.
  const save = async () => {
    if (saving) return;
    // A day half typed reads as none: it would clear the planned day.
    if (dayInput.current?.validity.badInput) return dayInput.current.focus();
    const op = saveOp(draft, steps);
    if (!op) return close();
    session.setStepDraft(step.id, { ...draft, saving: true, error: null });
    try {
      await session.updateBoard([op]);
      close();
    } catch (error) {
      session.setStepDraft(step.id, { ...draft, error: refusalText("Could not save the step", errorMessage(error)) });
      textInput.current?.focus();
    }
  };
  const changed = meanwhile(draft, steps, new Date());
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
        if (!saving) close();
      }}
    >
      {changed && (
        <p role="alert" className="text-[11.5px] text-attention selectable" data-testid="step-changed">
          {changed}
        </p>
      )}
      <textarea
        {...proseFieldProps}
        ref={textInput}
        aria-label="Step text"
        rows={1}
        className={cx(inputClass, "block resize-none py-1 leading-5")}
        value={text}
        readOnly={saving}
        onChange={(event) => type("text", event.target.value.replace(/[\r\n]+/g, " "))}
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
              onChange={(event) => type("day", event.target.value)}
              onKeyDown={onEnter}
            />
          </span>
        </label>
        {day && (
          <IconButton
            title="Clear the planned day"
            disabled={saving}
            onClick={() => {
              type("day", "");
              dayInput.current?.focus();
            }}
          >
            <X size={13} />
          </IconButton>
        )}
        <div className="ml-auto flex gap-1.5">
          <Button size="sm" variant="ghost" disabled={saving} onClick={close}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
      {draft.error && <Refusal message={draft.error} />}
    </div>
  );
}

/**
 * Add step: a field that adds each step typed at the end and stays open for the next one; Escape,
 * or leaving it empty, closes it. Refused, the text comes back unless another was typed meanwhile.
 */
function AddStep({ inList, adding, refusal, onOpen, onClose, onAdd }: {
  /** Below the steps, its icon in line with theirs; else under the empty view's sentence, close to it. */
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

export function Refusal({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-0.5 text-[11.5px] text-danger selectable">
      {message}
    </p>
  );
}
