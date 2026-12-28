// One automation (docs/adr/automations-page.md): what it is asked and how it runs on one side, its
// runs and what it follows from one to the next on the other, and a field to have its agent correct
// the instructions. The daemon owns the schedule and the file; this page only asks.

import type { RoutineInfo } from "@chauffeur/protocol";
import { ArrowUp, ArrowUpRight, MessageSquare, Pause, Pin, PinOff, Play, Power, WandSparkles } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { nextRun, runState, stateLabel, writerState } from "@/lib/automations";
import { awaitedLogins } from "@/lib/awaitedLogins";
import { permissionMode } from "@/lib/permissions";
import { loadChats, pinWorkspace, selectWorkspace, useApp } from "@/state/app";
import { correctInstructions, openConversation, runNow, setActive, useAnswerable } from "@/state/automations";
import { useWorkspaceSession } from "@/state/session";
import { Proposal } from "../Proposal";
import { Badge, Button, cx, IconButton, Spinner } from "../ui";
import { useAtLeast } from "../useAtLeast";
import { AutomationRuns, type ShownRun } from "./AutomationRuns";
import { BackToAutomations, CouldNotRun, LineField, RunIcon } from "./common";
import { LoginExpired } from "./LoginExpired";
import { RoutineEditor } from "./RoutineEditor";
import { useRoutineHistory } from "./routineHistory";
import { ToFollow } from "./ToFollow";

/** Narrower, the page has one column. */
const TWO_COLUMNS_PX = 860;

export function AutomationDetail({ routine: told }: { routine: RoutineInfo }) {
  const routine = useAnswerable(told);
  const workspace = useApp((s) => s.workspaces[routine.workspace_id]);
  const session = useWorkspaceSession(routine.workspace_id);
  const load = useRoutineHistory(routine);
  const connected = useApp((s) => s.connection.status === "open");
  // The runs' conversations, closed ones too: where each stands, and stood while the app was disconnected.
  useEffect(() => {
    if (connected) loadChats(routine.workspace_id);
  }, [routine.workspace_id, connected]);
  const last = routine.last_run;
  // The routine tells of its last run as it goes; the others are as read with its history.
  const known = load.history?.runs.map((run) => (run.chat_id === last?.chat_id ? { ...last, last_text: run.last_text } : run)) ?? (last ? [last] : []);
  const chats = useApp(useShallow((s) => known.map((run) => s.chats[run.chat_id])));
  const runs: ShownRun[] = known.map((run, index) => ({ run, chat: chats[index], state: runState(run, chats[index]) }));
  const [busy, setBusy] = useState<"run" | "state" | "save" | null>(null);
  const act = (what: "run" | "state", action: Promise<void>) => {
    setBusy(what);
    void action.finally(() => setBusy(null));
  };
  const page = useRef<HTMLElement>(null);
  const wide = useAtLeast(page, TWO_COLUMNS_PX);

  const { spec, state, version } = routine;
  const permissions = permissionMode(spec.permission_mode);
  const { label, tone } = stateLabel(routine, runs.map((one) => one.state));
  const archived = workspace?.state === "archived";
  const ready = workspace?.state === "ready";
  const instructions = (
    <div key="instructions" className={cx("px-4 py-4", wide && "overflow-y-auto border-r border-line px-6")}>
      <Heading title="Instructions">
        Version {version} · <span title={permissions.description}>permissions: {permissions.name}</span>
      </Heading>
      <div
        tabIndex={0}
        className="mb-4 max-h-[360px] overflow-y-auto rounded-lg border border-line-strong bg-panel px-3.5 py-3 leading-[1.55] whitespace-pre-wrap text-fg wrap-anywhere selectable"
        data-testid="instructions"
      >
        {spec.prompt.trim()}
      </div>
      <RoutineEditor routine={routine} load={load} locked={busy !== null} saving={busy === "save"} setSaving={(saving) => setBusy(saving ? "save" : null)} />
    </div>
  );
  const activity = (
    <div key="activity" className={cx("px-4 py-4", wide && "overflow-y-auto px-6")}>
      {routine.proposal && (
        <div className="mb-6">
          <Proposal key={routine.proposal.id} routine={routine} proposal={routine.proposal} />
        </div>
      )}
      <Heading title="Runs">
        {state === "active" ? `Next: ${nextRun(routine, new Date())}` : "Only when you run it"}
      </Heading>
      {routine.error && <CouldNotRun routine={routine} />}
      {awaitedLogins([routine]).map((awaited) => (
        <LoginExpired {...awaited} key={awaited.key} />
      ))}
      {workspace && (
        <>
          <AutomationRuns routine={routine} workspace={workspace} session={session} runs={runs} load={load} />
          <ToFollow workspace={workspace} session={session} />
        </>
      )}
    </div>
  );
  return (
    <section ref={page} className="flex min-h-0 flex-1 flex-col" data-testid="automation-detail">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4" data-tauri-drag-region>
        <BackToAutomations />
        <h1 className="min-w-0 truncate text-[13px] font-semibold" data-tauri-drag-region>
          {spec.name}
        </h1>
        <Badge tone={tone}>{label}</Badge>
        {archived && <Badge>Archived</Badge>}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {state === "active" ? (
            <Button size="sm" busy={busy === "state"} disabled={busy !== null} onClick={() => act("state", setActive(routine, false))}>
              <Pause size={12} /> Pause
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              busy={busy === "state"}
              disabled={busy !== null}
              onClick={() => act("state", setActive(routine, true))}
              title="Run it on its schedule; a run missed while the computer sleeps is caught up once"
            >
              <Power size={12} /> Activate
            </Button>
          )}
          <Button
            size="sm"
            busy={busy === "run"}
            disabled={!ready || !!workspace.moved_to || busy !== null}
            onClick={() => act("run", runNow(routine))}
            title={archived ? "Restore its workspace to run it" : workspace?.moved_to ? `Its workspace is on ${workspace.moved_to}: bring it back to run it` : undefined}
          >
            <Play size={12} /> Run now
          </Button>
          <Button size="sm" onClick={() => selectWorkspace(routine.workspace_id)} aria-label="Open workspace" title="Open its workspace: its conversations, tasks and files">
            <ArrowUpRight size={12} /> {wide && "Open workspace"}
          </Button>
          {workspace && !archived && (
            <IconButton
              title={workspace.pinned ? "Unpin its workspace from the sidebar" : "Pin its workspace in the sidebar"}
              onClick={() => void pinWorkspace(workspace.id, !workspace.pinned)}
              data-testid="pin-automation"
            >
              {workspace.pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </IconButton>
          )}
        </div>
      </header>
      {/* In one column the runs come first: one of them may wait for the user. */}
      <div className={cx("min-h-0 flex-1", wide ? "grid grid-cols-[minmax(0,9fr)_minmax(0,11fr)]" : "overflow-y-auto")}>
        {wide ? [instructions, activity] : [activity, instructions]}
      </div>
      {routine.refine_chat && (
        <div className={cx("shrink-0 border-t border-line py-3", wide ? "px-6" : "px-4")}>
          <Correct
            routine={routine}
            chat={routine.refine_chat}
            unavailable={ready ? null : archived ? "Its workspace is archived: restore it to correct the instructions" : "Its workspace is not ready yet"}
          />
        </div>
      )}
    </section>
  );
}

function Heading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-2 flex items-baseline justify-between gap-2">
      <h2 className="font-semibold text-fg">{title}</h2>
      <span className="truncate text-[12px] text-muted">{children}</span>
    </div>
  );
}

const WRITER = { waits: "Its agent asks you something", works: "Its agent is at work", failed: "Its agent stopped", done: "Its agent answered" };

/**
 * What was wrong, told to the agent that writes the instructions, whose chat then shows; and what
 * that agent is at, as when it writes a new automation's and ends by asking when to run it.
 */
function Correct({ routine, chat, unavailable }: { routine: RoutineInfo; chat: string; unavailable: string | null }) {
  const writer = useApp((s) => writerState(s.chats[chat], s.workspaces[routine.workspace_id]));
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    if (!(await correctInstructions(routine, text.trim()))) setSending(false);
  };
  return (
    <LineField
      icon={<WandSparkles size={15} />}
      label="Correct the instructions"
      placeholder={unavailable ?? "Say what was wrong: its agent corrects the instructions"}
      value={text}
      onChange={setText}
      onSubmit={() => void send()}
      disabled={unavailable !== null}
      locked={sending}
      testId="correct-instructions"
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        title="Open the chat of the agent that writes its instructions"
        onClick={() => void openConversation(routine, chat)}
        data-testid="open-refining-chat"
      >
        {writer ? (
          <>
            <RunIcon state={writer} size={13} /> {WRITER[writer]}
          </>
        ) : (
          <MessageSquare size={14} aria-label="Its agent's chat" />
        )}
      </Button>
      <IconButton type="submit" title="Send" disabled={unavailable !== null || sending || !text.trim()} data-testid="send-correction">
        {sending ? <Spinner size={13} /> : <ArrowUp size={15} />}
      </IconButton>
    </LineField>
  );
}
