// The Tasks view (docs/adr/tasks-replace-the-board-tab.md): the work the workspace's agents split between
// child workspaces, delegated chats, subagents and background commands, by what the user has to do about
// it. What waits for them comes first and is answered here; then the pull requests to review and what
// works now; then, folded, the board's steps to come, what is done and the board's note. It fills itself:
// only the steps and the note are written here, read-only while the workspace is not ready (archived,
// being created) or its machine does not answer.

import type { WorkspaceInfo } from "@chauffeur/protocol";
import { AlertTriangle, ChevronDown, ChevronRight, ListChecks, Pencil, Plus } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { boardLock } from "@/lib/board";
import { type DoneTask, type WaitingTask, type WorkspaceTasks, taskCounts } from "@/lib/workspaceTasks";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { type FoldedGroup, openGroup, useOpenGroups } from "@/state/tasksView";
import { ChatHostContext } from "../chat/chatHost";
import { useAppChatHost } from "../chat/useAppChatHost";
import { FileLinkContext } from "../FileLinks";
import { ImageSourceContext, Markdown } from "../Markdown";
import { Button, cx, EmptyState, Spinner } from "../ui";
import { useImageSource } from "../useImageSource";
import { useSteadyPresses } from "../useSteadyPresses";
import { useWorkspaceFileLinker } from "../WorkspaceFileLinker";
import { NoteEditor, useNoteEditing } from "./BoardNote";
import { type BoardChange, NextSteps, Refusal, StepRow, strayRefusal, useBoardChange } from "./BoardSteps";
import { useTasks } from "./TasksProvider";
import { DoneRow, ReviewRow, TaskList, WaitingCard, WorkingRow } from "./TaskRows";

/** The done tasks shown before the user asks for all of them. */
const DONE_SHOWN = 20;

export function TasksView({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const { id } = workspace;
  const tasks = useTasks();
  const load = useWorkspaceSelector(session, (s) => s.board);
  const relay = useWorkspaceSelector(session, (s) => s.relay);
  const root = useRef<HTMLDivElement>(null);
  const board = useBoardChange(session, load, root);
  const [draft, editing] = useNoteEditing(session);
  const open = useOpenGroups((s) => s[id]);
  const toggle = (group: FoldedGroup) => openGroup(id, group, !open?.[group]);

  // A request answered leaves at once: the daemon has the answer before it says so.
  const [answered, setAnswered] = useState<{ keys: ReadonlySet<string>; said: string }>({ keys: new Set(), said: "" });
  const onAnswered = useCallback((task: WaitingTask) => setAnswered(({ keys }) => ({ keys: new Set(keys).add(task.key), said: `Answer sent to ${task.name}` })), []);
  const waiting = useMemo(() => tasks.waiting.filter((task) => !answered.keys.has(task.key)), [tasks.waiting, answered]);

  const steady = useSteadyPresses(root);

  // A line that leaves with the focus in it gives it to its group's heading, else to the view: never to the
  // next task's buttons, where a second press would act on what was not read.
  const focusedGroup = useRef<string | null>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused && focused !== document.body) {
      if (!root.current?.contains(focused)) focusedGroup.current = null;
      return;
    }
    if (focusedGroup.current === null) return;
    const heading = root.current?.querySelector<HTMLElement>(`[data-group="${focusedGroup.current}"] [data-heading]`);
    (heading ?? root.current)?.focus({ preventScroll: true });
  });

  const reachable = !workspace.moved_to || relay?.connected !== false;
  const lock = boardLock(workspace.state, !reachable);
  const ready = load.status === "ready" ? load.board : null;
  const hasNote = !!ready?.note.text.trim();
  const empty = !!ready && taskCounts(tasks).open === 0 && tasks.done.length === 0 && !hasNote && !draft;
  const gone = strayRefusal(board);
  const editNote = (variant: "secondary" | "ghost") => ready && (
    <Button
      ref={editing.opener}
      variant={variant}
      size="sm"
      onClick={() => {
        openGroup(id, "note", true);
        editing.edit(ready.note);
      }}
      data-testid="note-edit"
    >
      {hasNote ? <Pencil size={12} /> : <Plus size={12} />} {hasNote ? "Edit" : "Add a note"}
    </Button>
  );
  return (
    <div
      ref={root}
      tabIndex={-1}
      className="h-full overflow-y-auto outline-none"
      onFocusCapture={(event) => {
        focusedGroup.current = event.target.closest("[data-group]")?.getAttribute("data-group") ?? "";
      }}
      onBlurCapture={(event) => {
        // A button disabled while its answer is on its way loses the focus: the user did not leave.
        if (!event.target.matches(":disabled")) focusedGroup.current = null;
      }}
      {...steady}
      data-testid="tasks-view"
    >
      <div className="mx-auto flex min-h-full max-w-3xl flex-col gap-3.5 px-3 py-3">
        <p role="status" className="sr-only">
          {answered.said}
        </p>
        {lock && (
          <p className="px-1 text-[12px] text-muted" data-testid="board-locked">
            {lock}
          </p>
        )}
        {waiting.length > 0 && <Waiting tasks={waiting} readOnly={!reachable} onAnswered={onAnswered} />}
        {tasks.review.length > 0 && (
          <Group id="review" title="To review" count={tasks.review.length} dot="bg-accent">
            <TaskList>
              {tasks.review.map((task) => (
                <ReviewRow key={task.key} task={task} />
              ))}
            </TaskList>
          </Group>
        )}
        {tasks.working.length > 0 && (
          <Group id="working" title="Working" count={tasks.working.length} dot="bg-working">
            <TaskList>
              {tasks.working.map((task, i) => (
                <WorkingRow key={task.key} task={task} leads={(tasks.working[i + 1]?.depth ?? 0) > task.depth} readOnly={!reachable} />
              ))}
            </TaskList>
          </Group>
        )}
        {load.status === "loading" && (
          <div className="flex justify-center py-2 text-faint" data-testid="board-loading">
            <Spinner />
          </div>
        )}
        {load.status === "error" && (
          <EmptyState icon={<AlertTriangle size={22} />} title="Could not read the board's steps and note">
            {/* A refused change reads the board again: when that fails too, why it was refused still shows. */}
            {board.refusal && <Refusal message={board.refusal.message} />}
            <p className="selectable">{load.message}</p>
            <Button size="sm" className="mt-3" onClick={() => session.readBoard()}>
              Try again
            </Button>
          </EmptyState>
        )}
        {gone && ready && <Refusal message={gone} />}
        {ready && (tasks.next.length > 0 || empty || !lock) && (
          <section aria-label="Next" data-group="next" className={cx("flex gap-x-2", empty ? "flex-1 flex-wrap content-center justify-center" : "flex-col")}>
            {empty && (
              <div className="basis-full">
                <EmptyState icon={<ListChecks size={22} />} title={lock ? "Nothing here" : "Nothing here yet"}>
                  {!lock &&
                    "The work of this workspace's agents shows here by itself: child workspaces, delegated chats, subagents, and the pull " +
                      "requests to review. What waits for you comes first, and you answer it here."}
                </EmptyState>
              </div>
            )}
            {tasks.next.length > 0 && (
              <Fold title="Next" count={tasks.next.length} detail={nextDetail(tasks)} open={!!open?.next} onToggle={() => toggle("next")} />
            )}
            {(open?.next || tasks.next.length === 0) && (
              <NextSteps next={tasks.next} editable={!lock} board={board} alone={empty} onAdding={() => openGroup(id, "next", true)} />
            )}
            {empty && !lock && <div className="-mt-5">{editNote("secondary")}</div>}
          </section>
        )}
        {tasks.done.length > 0 && (
          <section aria-label="Done" data-group="done">
            <Fold title="Done" count={tasks.done.length} detail={doneDetail(tasks.done)} open={!!open?.done} onToggle={() => toggle("done")} />
            {open?.done && <Done tasks={tasks.done} editable={!lock} board={board} />}
          </section>
        )}
        {ready && (draft || hasNote) && (
          <section aria-label="Note" data-group="note">
            <Fold title="Note" open={!!open?.note || !!draft} onToggle={() => toggle("note")}>
              {open?.note && !draft && !lock && editNote("ghost")}
            </Fold>
            {draft ? (
              <NoteEditor draft={draft} note={ready.note} editing={editing} locked={!!lock} />
            ) : (
              open?.note && <Note workspace={workspace} text={ready.note.text} />
            )}
          </section>
        )}
        {ready && !draft && !hasNote && !empty && !lock && <div className="-ml-2">{editNote("ghost")}</div>}
      </div>
    </div>
  );
}

/** A group always open: its heading takes the focus of a line that leaves. */
function Group({ id, title, count, dot, children }: { id: string; title: string; count: number; dot: string; children: ReactNode }) {
  return (
    <section aria-label={title} data-group={id}>
      <h3 tabIndex={-1} data-heading className="mb-1 flex h-5 items-center gap-1.5 rounded px-1 text-[12px] font-semibold text-muted">
        <span className={cx("h-1.5 w-1.5 rounded-full", dot)} />
        {title}
        <span className="font-normal text-faint">{count}</span>
      </h3>
      {children}
    </section>
  );
}

/** The heading of a folded group: a press opens it. */
function Fold({ title, count, detail, open, onToggle, children }: {
  title: string;
  count?: number;
  /** What it holds that is worth opening it for. */
  detail?: ReactNode;
  open: boolean;
  onToggle: () => void;
  /** At the end of its line. */
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-6 items-center justify-between gap-2">
      <h3 className="min-w-0">
        <button
          type="button"
          data-heading
          aria-expanded={open}
          className="flex h-6 max-w-full items-center gap-1.5 rounded pr-1.5 text-[12px] font-semibold text-muted hover:text-fg"
          onClick={onToggle}
        >
          {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
          {title}
          {count !== undefined && <span className="font-normal text-faint">{count}</span>}
          {detail}
        </button>
      </h3>
      {children}
    </div>
  );
}

/** The steps under way and blocked, told while the group is folded. */
function nextDetail({ next }: WorkspaceTasks): ReactNode {
  const under = next.filter((step) => step.status === "in_progress").length;
  const blocked = next.filter((step) => step.status === "blocked").length;
  return (
    <>
      {under > 0 && <span className="truncate font-normal text-working">{under} in progress</span>}
      {blocked > 0 && <span className="truncate font-normal text-attention">{blocked} blocked</span>}
    </>
  );
}

function doneDetail(done: DoneTask[]): ReactNode {
  const failed = done.filter((task) => task.failed).length;
  return failed > 0 && <span className="font-normal text-danger">{failed} stopped on an error</span>;
}

function Waiting({ tasks, readOnly, onAnswered }: { tasks: WaitingTask[]; readOnly: boolean; onAnswered: (task: WaitingTask) => void }) {
  const host = useAppChatHost();
  return (
    <ChatHostContext.Provider value={host}>
      <Group id="waiting" title="Waiting for you" count={tasks.length} dot="bg-attention">
        <div className="flex flex-col gap-2">
          {tasks.map((task) => (
            <WaitingCard key={task.key} task={task} readOnly={readOnly} onAnswered={onAnswered} />
          ))}
        </div>
      </Group>
    </ChatHostContext.Provider>
  );
}

function Done({ tasks, editable, board }: { tasks: DoneTask[]; editable: boolean; board: BoardChange }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className="flex flex-col pl-4">
        {(all ? tasks : tasks.slice(0, DONE_SHOWN)).map((task) =>
          task.kind === "step" ? <StepRow key={task.key} step={task.step} editable={editable} board={board} /> : <DoneRow key={task.key} task={task} />,
        )}
      </ul>
      {!all && tasks.length > DONE_SHOWN && (
        <Button variant="ghost" size="sm" className="ml-1.5" onClick={() => setAll(true)}>
          Show all {tasks.length}
        </Button>
      )}
    </>
  );
}

function Note({ workspace, text }: { workspace: WorkspaceInfo; text: string }) {
  // Files the note names open in the Files view, as in a chat.
  const linker = useWorkspaceFileLinker(workspace.id, workspace.path, { from: "tasks" });
  const imageSource = useImageSource(workspace.id, null);
  return (
    <FileLinkContext.Provider value={linker}>
      <ImageSourceContext.Provider value={imageSource}>
        <div className="px-1 pt-1">
          <Markdown text={text} />
        </div>
      </ImageSourceContext.Provider>
    </FileLinkContext.Provider>
  );
}
