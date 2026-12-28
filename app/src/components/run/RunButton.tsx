// The Run button of a workspace's header (docs/adr/run-button-replaces-processes.md): it runs the
// repos' command, then is where that answers, with Stop. Its menu has the other commands, the logins they
// need and how to add one; with no command known, it says what to do about that.

import type { WorkspaceInfo } from "@chauffeur/protocol";
import { ArrowUpRight, ChevronDown, Play, Square } from "lucide-react";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { workspaceRepos } from "@/lib/format";
import { mainRun, type Run, runKey, runLabel, runsOf, runStateText } from "@/lib/runCommands";
import { requestOutput } from "@/state/app";
import { openRun, run, stopRun } from "@/state/run";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { cx, Spinner } from "../ui";
import { useNow } from "../useNow";
import { RunPanel } from "./RunPanel";

export function RunButton({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const commands = useWorkspaceSelector(session, (s) => s.commands);
  const processes = useWorkspaceSelector(session, (s) => s.processes);
  const processOrder = useWorkspaceSelector(session, (s) => s.processOrder);
  // What an agent or the user wrote may declare other commands; the session reads them as it opens.
  const changes = useWorkspaceSelector(session, (s) => s.turnsEnded + s.worktreesChanged);
  useEffect(() => {
    const read = () => session.state.live && void session.readProcesses();
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [session, changes]);

  const runs = runsOf({ commands, processes, processOrder }, workspace, Date.now());
  // It is said to start for a while only: seen again until then.
  useNow(runs.some(({ state }) => state.at === "starting") ? 1_000 : null);
  const repos = workspaceRepos(workspace);
  const main = mainRun(runs);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLButtonElement>(null);
  /** The command asked to run or to stop, until it is done. */
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (one: Run, action: () => Promise<unknown>, byKeyboard?: boolean) => {
    setBusy(runKey(one.command));
    await action();
    flushSync(() => setBusy(null));
    // What the keyboard pressed was disabled meanwhile, and may be gone: it goes on from the button.
    if (byKeyboard) button.current?.focus();
  };
  // Refused, it may have become another command: it is read again before the next press.
  const start = (one: Run, byKeyboard?: boolean) => act(one, async () => (await run(workspace.id, one.command)) || session.readProcesses(), byKeyboard);
  const stop = (one: Run, byKeyboard?: boolean) => act(one, () => stopRun(one.process!, workspace.id), byKeyboard);
  const isBusy = (one: Run) => busy === runKey(one.command);

  const name = main && runLabel(main.command, repos.length);
  const face = faceOf(main, name, {
    menu: () => setOpen((shown) => !shown),
    run: (byKeyboard) => main && void start(main, byKeyboard),
    output: () => main?.process && requestOutput(workspace.id, main.process.id, true),
  });
  const loading = commands === null;
  const waits = main !== null && isBusy(main);
  return (
    <div
      ref={anchor}
      role="group"
      aria-label="Run"
      data-testid="run"
      data-run-state={main?.state.at}
      className={cx("inline-flex h-6 shrink-0 items-stretch rounded-md border text-[12px] text-fg", face.tone)}
    >
      <button
        ref={button}
        type="button"
        disabled={loading || (waits && !main.process?.running)}
        onClick={onPress(face.onClick)}
        title={face.title}
        data-testid="run-main"
        className="inline-flex items-center gap-1.5 rounded-l-md px-2 font-medium hover:bg-hover disabled:pointer-events-none disabled:opacity-50"
      >
        {waits && !main.process?.running ? <Spinner size={11} /> : face.icon}
        {face.label}
      </button>
      {main && main.state.at !== "idle" && (
        <Side
          title={main.process?.running ? `Stop ${name}` : `Run ${name} again`}
          disabled={waits}
          onClick={(byKeyboard) => void (main.process?.running ? stop : start)(main, byKeyboard)}
        >
          {waits ? <Spinner size={11} /> : main.process?.running ? <Square size={9} fill="currentColor" /> : <Play size={10} fill="currentColor" />}
        </Side>
      )}
      <button
        ref={menu}
        type="button"
        disabled={loading}
        onClick={() => setOpen((shown) => !shown)}
        title="Commands and connections"
        aria-label="Commands and connections"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="run-menu"
        className={cx("inline-flex w-6 items-center justify-center rounded-r-md border-l border-inherit hover:bg-hover disabled:pointer-events-none disabled:opacity-50", open && "bg-hover")}
      >
        <ChevronDown size={12} className="text-muted" />
      </button>
      <span role="status" className="sr-only">
        {main && main.state.at !== "idle" && `${name}: ${runStateText(main.state)}`}
      </span>
      {open && (
        <RunPanel
          anchor={anchor}
          workspace={workspace}
          session={session}
          repos={repos}
          runs={runs}
          busy={isBusy}
          onRun={(one) => void start(one)}
          onStop={(one) => void stop(one)}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) menu.current?.focus();
          }}
        />
      )}
    </div>
  );
}

type Press = (byKeyboard: boolean) => void;

/** The second press of a double click is left out: it was for what the button was. */
const onPress = (act: Press) => (event: MouseEvent) => {
  if (event.detail < 2) act(event.detail === 0);
};

function Side({ title, disabled, onClick, children }: { title: string; disabled: boolean; onClick: Press; children: ReactNode }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPress(onClick)}
      title={title}
      aria-label={title}
      data-testid="run-side"
      className="inline-flex w-6 items-center justify-center border-l border-inherit hover:bg-hover disabled:pointer-events-none"
    >
      {children}
    </button>
  );
}

type Face = { icon: ReactNode; label: ReactNode; title: string; tone: string; onClick: Press };

const PLAIN = "border-line bg-raised";
const RUNS = "border-success/40 bg-success/10";

/** What the button shows and does, for the run it is about. */
function faceOf(main: Run | null, name: string | null, act: Record<"menu" | "run" | "output", Press>): Face {
  const state = main?.state ?? { at: "idle" };
  switch (state.at) {
    case "idle":
      return {
        icon: <Play size={10} fill="currentColor" />,
        label: "Run",
        title: main ? `Run ${name}: ${main.command.command}` : "Run this workspace's repos",
        tone: PLAIN,
        onClick: main ? act.run : act.menu,
      };
    case "starting":
      return { icon: <Spinner size={11} />, label: "Starting…", title: `${name} starts: show its output`, tone: PLAIN, onClick: act.output };
    case "running": {
      const { port } = state;
      if (port === null) return { icon: <Dot tone="bg-success" />, label: "Running", title: `${name} runs: show its output`, tone: RUNS, onClick: act.output };
      return {
        icon: <Dot tone="bg-success" />,
        label: (
          <>
            <span className="font-mono text-[11.5px] font-normal">localhost:{port}</span> <span className="@max-[760px]:hidden">Open</span> <ArrowUpRight size={12} />
          </>
        ),
        title: `Open http://localhost:${port} in your browser`,
        tone: RUNS,
        onClick: () => openRun(port),
      };
    }
    case "stopped":
      return {
        icon: <Dot tone={state.failed ? "bg-danger" : "bg-faint"} />,
        label: (
          <>
            Stopped
            {state.line && <span className="max-w-[180px] truncate font-mono text-[11.5px] font-normal text-muted @max-[760px]:max-w-[90px]">{state.line}</span>}
          </>
        ),
        title: `${name} stopped by itself${state.line ? `: ${state.line}` : ""}. Show its output`,
        tone: state.failed ? "border-danger/40 bg-danger/10" : PLAIN,
        onClick: act.output,
      };
  }
}

const Dot = ({ tone }: { tone: string }) => <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", tone)} />;
