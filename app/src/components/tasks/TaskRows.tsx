// The lines of the Tasks view: a request waiting for the user, answered in its card; a pull request to
// review; what works now, with what it did last; what is done. A task's name opens it where it runs.

import type { AgentKind } from "@chauffeur/protocol";
import { Check, CircleX, GitMerge, GitPullRequest, Square } from "lucide-react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { emptyChatView, reduceChat } from "@/lib/chat";
import { formatElapsed, relativeTime, workspaceName } from "@/lib/format";
import { forgeWords } from "@/lib/forge";
import { AGENT_SHORT_NAMES } from "@/lib/models";
import { openExternal } from "@/lib/native";
import { PR_STATUS_LABEL } from "@/lib/prSummary";
import { whenText } from "@/lib/routines";
import { errorMessage } from "@/lib/rpc";
import { MAX_TASK_INDENT } from "@/lib/tasks";
import { type ChatStep, chatStep, type DoneTask, type ReviewTask, type WaitingTask, WORK_LABEL, type WorkingTask, type WorkKind } from "@/lib/workspaceTasks";
import { client, reopenChat, selectChat, selectWorkspace, setTab, toast, useApp } from "@/state/app";
import { answerRequest } from "@/state/childRequests";
import { useForge } from "@/state/gitlab";
import { AgentIcon } from "../AgentIcon";
import { RequestCard, type Respond, WorkspaceIdContext, WorkspacePathContext } from "../chat/ChatItems";
import { QuestionPrompt } from "../chat/QuestionPrompt";
import { OWN_TASKS_ON_STOP } from "../chat/TasksPanel";
import { Button, cx, IconButton, Spinner } from "../ui";
import { useNow } from "../useNow";

/** Shows a task where it runs: its workspace, on its chat, put back among the tabs if it was closed. */
function openTask({ workspaceId, chatId }: { workspaceId: string; chatId: string | null }) {
  const { chats, selectedId } = useApp.getState();
  // The keyboard goes there too, which a chat's question would else leave to this view.
  if (document.activeElement instanceof window.HTMLElement) document.activeElement.blur();
  if (workspaceId !== selectedId) selectWorkspace(workspaceId);
  if (!chatId) return;
  if (chats[chatId]?.closed) void reopenChat(chatId);
  else selectChat(workspaceId, chatId);
  setTab(workspaceId, "chat");
}

const NAME = "min-w-0 truncate rounded text-left hover:underline";

/** What a task is and its agent, then since when. */
function About({ kind, agent, children }: { kind: WorkKind; agent: AgentKind | null; children?: ReactNode }) {
  return (
    <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-muted">
      {agent && (
        <span className="inline-flex" title={AGENT_SHORT_NAMES[agent]}>
          <AgentIcon agent={agent} size={12} />
          <span className="sr-only">{AGENT_SHORT_NAMES[agent]}</span>
        </span>
      )}
      {WORK_LABEL[kind]}
      {children && <span className="tabular-nums text-faint">· {children}</span>}
    </span>
  );
}

function Ago({ at }: { at: string }) {
  return relativeTime(at, useNow(30_000));
}

function Elapsed({ since }: { since: string }) {
  return formatElapsed(useNow(1000) - Date.parse(since));
}

/**
 * A request of another chat, answered here as in that chat, its card showing all it would allow.
 * `onAnswered` once the answer is given, here or elsewhere.
 */
export const WaitingCard = memo(function WaitingCard({ task, readOnly, onAnswered }: { task: WaitingTask; readOnly: boolean; onAnswered: (task: WaitingTask) => void }) {
  const name = useRef<HTMLButtonElement>(null);
  const { request } = task;
  const respond: Respond = async (_, response) => {
    if (request && (await answerRequest(request, response))) onAnswered(task);
  };
  return (
    <article aria-label={task.name} className="rounded-lg border border-attention/40 bg-attention/[0.06] px-3 pb-2.5 pt-1.5">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-2">
        <button
          ref={name}
          type="button"
          title={`Open ${task.name}`}
          className={cx(NAME, "text-[12px] font-medium text-muted hover:text-fg")}
          onClick={() => openTask(task)}
        >
          {task.name}
        </button>
        <About kind={task.kind} agent={task.agent}>
          {task.since && <Ago at={task.since} />}
        </About>
      </div>
      {!request ? (
        <p className="text-[12.5px] text-fg">It waits for you: open it to answer.</p>
      ) : (
        <WorkspaceIdContext.Provider value={request.workspace.id}>
          <WorkspacePathContext.Provider value={request.workspace.path}>
            {/* The request's own card, without its frame: this one is around it. */}
            <div className="[&_[data-request-state]]:my-0 [&_[data-request-state]]:border-0 [&_[data-request-state]]:bg-transparent [&_[data-request-state]]:p-0">
              {request.item.kind !== "question" ? (
                <RequestCard item={request.item} readOnly={readOnly} respond={respond} whole />
              ) : readOnly ? (
                request.item.questions.map(({ question }) => (
                  <p key={question} className="font-medium text-fg selectable">
                    {question}
                  </p>
                ))
              ) : (
                <QuestionPrompt item={request.item} respond={respond} onEscape={() => name.current?.focus()} embedded />
              )}
            </div>
          </WorkspacePathContext.Provider>
        </WorkspaceIdContext.Provider>
      )}
    </article>
  );
});

/** A list of lines in one frame. */
export function TaskList({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-panel">{children}</ul>;
}

const LINE = "flex items-start gap-2.5 px-3 py-1.5";

/** A pull request ready for the user to read, on GitHub or GitLab. */
export const ReviewRow = memo(function ReviewRow({ task: { pr, status, child } }: { task: ReviewTask }) {
  const words = forgeWords(useForge());
  const { url } = pr;
  return (
    <li className={LINE}>
      <GitPullRequest size={14} className="mt-[3px] shrink-0 text-accent" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-fg" title={pr.title ?? undefined}>
          {pr.title ?? pr.branch}
        </div>
        <div className="flex flex-wrap gap-x-1 text-[12px] text-muted">
          <span>
            {words.short} {words.number(pr.number)} · {pr.repo} · checks passed
            {status !== "ready" && status !== "open" && ` · ${PR_STATUS_LABEL[status]}`}
          </span>
          {child && (
            <span className="flex min-w-0">
              ·&nbsp;
              <button
                type="button"
                title={`Open ${workspaceName(child)}`}
                className={cx(NAME, "hover:text-fg")}
                onClick={() => openTask({ workspaceId: child.id, chatId: null })}
              >
                {workspaceName(child)}
              </button>
            </span>
          )}
        </div>
      </div>
      {url && (
        <Button size="sm" className="self-center" title={`Open ${words.number(pr.number)} on ${words.name}`} onClick={() => void openExternal(url)}>
          Review
        </Button>
      )}
    </li>
  );
});

/** Events of a chat's end that say where it stands: a few steps of its own, among its subagents'. */
const TAIL = 60;

/**
 * Where a child's chat at work stands, followed on the machine it runs on while its line shows: the end of its
 * conversation, then each event it stores, without the tokens. Null for none.
 */
function useChildStep(chatId: string | null, base: string | null, machine: string | null): ChatStep | null {
  const [step, setStep] = useState<ChatStep | null>(null);
  useEffect(() => {
    setStep(null);
    if (!chatId) return;
    let view = emptyChatView;
    const subscription = client.subscribe(
      { all: false, registry: false, workspaces: [], chats: [chatId], ephemeral: false, after_seq: 0, replay: { part: "tail", per_chat: TAIL } },
      (envelope) => {
        view = reduceChat(view, envelope);
        if (view.items.length > 2 * TAIL) view = { ...view, items: view.items.slice(-TAIL) };
        const next = chatStep(view, base);
        setStep((current) => (current?.text === next.text && current?.since === next.since ? current : next));
      },
    );
    return () => subscription.close();
  }, [chatId, base, machine]);
  return step;
}

/** What works now. `leads`: tasks it started run under it. */
export const WorkingRow = memo(function WorkingRow({ task, leads, readOnly }: { task: WorkingTask; leads: boolean; readOnly: boolean }) {
  const { stop } = task;
  const path = useApp((s) => s.workspaces[task.workspaceId]?.path ?? null);
  const machine = useApp((s) => s.workspaces[task.workspaceId]?.moved_to ?? null);
  const child = useChildStep(task.kind === "child" && stop ? task.chatId : null, path, machine);
  const since = child?.since ?? task.since;
  const step = task.step ?? child?.text ?? null;
  const [stopping, setStopping] = useState(false);
  const end = async () => {
    if (!stop) return;
    setStopping(true);
    try {
      if ("task" in stop) await client.call("chat.stop_task", { chat: stop.chat, task_id: stop.task });
      else await Promise.all(stop.chats.map((chat) => client.call("chat.interrupt", { chat })));
    } catch (error) {
      toast(`Could not stop ${task.name}: ${errorMessage(error)}`, "error");
    } finally {
      setStopping(false);
    }
  };
  return (
    <li className={LINE} style={{ paddingLeft: 12 + Math.min(task.depth, MAX_TASK_INDENT) * 18 }}>
      <Spinner size={13} className="mt-[3px] shrink-0 text-working" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-x-2">
          <button
            type="button"
            title={task.kind === "child" || task.kind === "delegated" ? `Open ${task.name}` : `${task.name}\nOpen its chat`}
            className={cx(NAME, "font-medium text-fg")}
            onClick={() => openTask(task)}
          >
            {task.name}
          </button>
          <About kind={task.kind} agent={task.agent}>
            {since && <Elapsed since={since} />}
          </About>
        </div>
        {step && (
          <div className="truncate text-[12px] text-muted" title={step}>
            {step}
          </div>
        )}
      </div>
      {stop && !readOnly && (
        <IconButton
          title={leads && task.kind === "subagent" ? OWN_TASKS_ON_STOP : `Stop ${task.name}`}
          className="shrink-0 self-center"
          disabled={stopping}
          onClick={() => void end()}
          data-testid="stop-working"
        >
          {stopping ? <Spinner size={12} /> : <Square size={12} />}
        </IconButton>
      )}
    </li>
  );
});

/** A child workspace or a delegated chat that finished, or a pull request merged. */
export const DoneRow = memo(function DoneRow({ task }: { task: Exclude<DoneTask, { kind: "step" }> }) {
  const words = forgeWords(useForge());
  if (task.kind === "pr") {
    const { pr, child } = task;
    const { url } = pr;
    return (
      <DoneLine
        icon={<GitMerge size={13} className="text-accent" />}
        name={pr.title ?? pr.branch}
        about={[`${words.short} ${words.number(pr.number)} merged`, pr.repo, child && workspaceName(child)]}
        title={`Open ${words.number(pr.number)} on ${words.name}`}
        onOpen={url ? () => void openExternal(url) : undefined}
      />
    );
  }
  return (
    <DoneLine
      icon={task.failed ? <CircleX size={13} className="text-danger" /> : <Check size={13} className="text-success" />}
      name={task.name}
      about={[WORK_LABEL[task.kind], task.failed && "stopped on an error", task.at && whenText(task.at, new Date())]}
      failed={task.failed}
      title={`Open ${task.name}`}
      onOpen={() => openTask(task)}
    />
  );
});

function DoneLine({ icon, name, about, failed = false, title, onOpen }: {
  icon: ReactNode;
  name: string;
  /** What is known of it; what is not is left out. */
  about: Array<string | false | null>;
  failed?: boolean;
  title: string;
  onOpen?: () => void;
}) {
  return (
    <li className="flex items-start gap-2.5 py-1">
      <span className="mt-[3px] flex w-3.5 shrink-0 justify-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <button type="button" title={title} disabled={!onOpen} className={cx(NAME, "block max-w-full text-muted hover:text-fg")} onClick={onOpen}>
          {name}
        </button>
        <div className={cx("text-[11.5px]", failed ? "text-danger" : "text-faint")}>{about.filter(Boolean).join(" · ")}</div>
      </div>
    </li>
  );
}
