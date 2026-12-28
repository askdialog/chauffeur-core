// What the Run button opens (docs/adr/run-button-replaces-processes.md): the commands with what each is at,
// the workspace's logins, and how to add a command; first of all, when there is none, the agent's help.

import type { RunCommand, WorkspaceInfo } from "@chauffeur/protocol";
import { ArrowUpRight, Pencil, Play, Plus, Square, WandSparkles } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { names } from "@/lib/format";
import { findRunMessage, type Run, runKey, runLabel, runStateText } from "@/lib/runCommands";
import { askInNewChat, requestOutput } from "@/state/app";
import { openRun, saveAndRun } from "@/state/run";
import type { WorkspaceSession } from "@/state/session";
import { Button, cx, IconButton, Select } from "../ui";
import { Connections } from "./Connections";

const WIDTH = 348;

type Props = {
  anchor: RefObject<HTMLElement | null>;
  workspace: WorkspaceInfo;
  session: WorkspaceSession;
  repos: string[];
  runs: Run[];
  busy: (run: Run) => boolean;
  onRun: (run: Run) => void;
  onStop: (run: Run) => void;
  /** `refocus` unless something else took the focus. */
  onClose: (refocus: boolean) => void;
};

export function RunPanel({ anchor, workspace, session, repos, runs, busy, onRun, onStop, onClose }: Props) {
  /** The command being written: a new one, or one that is changed. */
  const [writing, setWriting] = useState<{ changes: RunCommand | null } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<React.CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (rect) setStyle({ top: rect.bottom + 6, left: Math.max(8, Math.min(rect.right - WIDTH, window.innerWidth - WIDTH - 8)), width: WIDTH });
  }, [anchor]);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element;
      if (!anchor.current?.contains(target) && !target.closest?.("[data-popover]")) close.current(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      const controls = [...(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled), textarea") ?? [])];
      const at = controls.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Escape") {
        // A list opened from here closes first.
        if (document.querySelector("[role=listbox]")) return;
        close.current(true);
      } else if (event.key === "Tab" && controls.length > 0 && (at < 0 || at === (event.shiftKey ? 0 : controls.length - 1))) {
        controls[event.shiftKey ? controls.length - 1 : 0].focus();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onResize = () => close.current(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [anchor]);

  // The keyboard starts on what each screen is for, once it is in its place: nothing hidden takes the focus.
  const screen = style.visibility === "hidden" ? null : writing ? "write" : runs.length > 0 ? "list" : "start";
  useEffect(() => {
    if (screen) panel.current?.querySelector<HTMLElement>("textarea, [data-autofocus]")?.focus({ preventScroll: true });
  }, [screen]);

  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={`Run ${names(repos)}`}
      data-popover
      data-testid="run-panel"
      className="fixed z-[60] max-h-[calc(100dvh-80px)] overflow-y-auto rounded-xl border border-line-strong bg-panel text-[12.5px] shadow-2xl shadow-black/70"
      style={style}
    >
      {writing ? (
        <WriteCommand workspace={workspace} repos={repos} runs={runs} changes={writing.changes} onBack={() => setWriting(null)} onDone={() => onClose(true)} />
      ) : runs.length === 0 ? (
        <>
          <Start workspace={workspace} repos={repos} onWrite={() => setWriting({ changes: null })} onAsked={() => onClose(false)} />
          <Connections workspace={workspace} session={session} />
        </>
      ) : (
        <>
          <div className="divide-y divide-line">
            {runs.map((one) => (
              <RunRow
                key={runKey(one.command)}
                run={one}
                name={runLabel(one.command, repos.length)}
                busy={busy(one)}
                onRun={() => onRun(one)}
                onStop={() => onStop(one)}
                onChange={() => setWriting({ changes: one.command })}
                onOutput={() => {
                  requestOutput(workspace.id, one.process!.id, true);
                  onClose(false);
                }}
              />
            ))}
          </div>
          <Connections workspace={workspace} session={session} />
          <div className="border-t border-line px-3 py-1.5">
            <TextButton onClick={() => setWriting({ changes: null })} testId="run-add">
              <Plus size={13} /> Add a command
            </TextButton>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

/** Nothing is known to run the repos: the agent finds it, or the user writes it. */
function Start({ workspace, repos, onWrite, onAsked }: { workspace: WorkspaceInfo; repos: string[]; onWrite: () => void; onAsked: () => void }) {
  const [asking, setAsking] = useState(false);
  const ask = async () => {
    setAsking(true);
    const asked = await askInNewChat(workspace.id, findRunMessage(repos));
    setAsking(false);
    if (asked) onAsked();
  };
  return (
    <div className="p-3.5">
      <p className="mb-3 text-[13px] text-fg">See this workspace's version of {names(repos)} running, in your browser.</p>
      <Button data-autofocus variant="primary" className="h-[30px] w-full" busy={asking} onClick={() => void ask()} data-testid="run-ask-agent">
        <WandSparkles size={13} /> Let the agent find how to run it
      </Button>
      <p className="mt-2 mb-1 text-muted">It reads the repo and proposes a command. Nothing starts before you say yes.</p>
      <TextButton onClick={onWrite} testId="run-write">
        Write the command myself
      </TextButton>
    </div>
  );
}

function RunRow({
  run: { command, process, state },
  name,
  busy,
  onRun,
  onStop,
  onChange,
  onOutput,
}: {
  run: Run;
  name: string;
  busy: boolean;
  onRun: () => void;
  onStop: () => void;
  onChange: () => void;
  onOutput: () => void;
}) {
  const text = (
    <>
      <span className="block truncate font-mono text-[12px] font-medium text-fg">{name}</span>
      <span className={cx("block truncate text-[11.5px]", state.at === "stopped" && state.failed ? "text-danger" : "text-muted")}>{runStateText(state)}</span>
    </>
  );
  const port = state.at === "running" ? state.port : null;
  const dot = state.at === "running" ? "bg-success" : state.at === "starting" ? "animate-pulse-dot bg-working" : state.at === "stopped" && state.failed ? "bg-danger" : "bg-faint/60";
  return (
    <div className="group flex min-h-12 items-center gap-2 py-1.5 pr-2.5 pl-3" data-run={name}>
      <span className={cx("h-2 w-2 shrink-0 rounded-full", dot)} />
      {state.at === "idle" ? (
        <span className="min-w-0 flex-1" title={command.command}>
          {text}
        </span>
      ) : (
        <button type="button" onClick={onOutput} title={state.at === "stopped" && state.line ? `${state.line}. Show its output` : "Show its output"} className="min-w-0 flex-1 rounded text-left hover:underline">
          {text}
        </button>
      )}
      {!process?.running && (
        <IconButton title={`Change what ${name} runs`} onClick={onChange} className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
          <Pencil size={12} />
        </IconButton>
      )}
      {port !== null && (
        <Button data-autofocus size="sm" onClick={() => openRun(port)}>
          <ArrowUpRight size={12} /> Open
        </Button>
      )}
      {process?.running ? (
        <Button data-autofocus size="sm" busy={busy} onClick={onStop}>
          {!busy && <Square size={9} fill="currentColor" />} Stop
        </Button>
      ) : (
        <Button data-autofocus size="sm" busy={busy} onClick={onRun}>
          {!busy && <Play size={10} fill="currentColor" />} Run
        </Button>
      )}
    </div>
  );
}

/** The user writes a command, or changes one: kept for them, on the machine the workspace runs on. */
function WriteCommand({
  workspace,
  repos,
  runs,
  changes,
  onBack,
  onDone,
}: {
  workspace: WorkspaceInfo;
  repos: string[];
  runs: Run[];
  changes: RunCommand | null;
  onBack: () => void;
  onDone: () => void;
}) {
  const id = useId();
  const [repo, setRepo] = useState(changes?.repo ?? repos.find((one) => !runs.some(({ command }) => command.repo === one)) ?? repos[0] ?? "");
  const [text, setText] = useState(changes?.command ?? "");
  const [saving, setSaving] = useState(false);
  const save = async (event: FormEvent | KeyboardEvent) => {
    event.preventDefault();
    if (!text.trim() || saving) return;
    setSaving(true);
    const saved = await saveAndRun({ workspace: workspace.id, repo, name: changes?.name, command: text, keep: "me" });
    setSaving(false);
    if (saved) onDone();
  };
  return (
    <form className="p-3.5" onSubmit={(event) => void save(event)}>
      <div className="flex min-h-6 items-center gap-2">
        <label htmlFor={id} className="min-w-0 flex-1 truncate font-medium text-fg">
          Command for {changes ? runLabel(changes, 2) : repos.length > 1 ? "" : repo}
        </label>
        {!changes && repos.length > 1 && <Select value={repo} options={repos.map((one) => ({ value: one, label: one }))} onChange={setRepo} title="Repo it runs" width={220} />}
      </div>
      <textarea
        id={id}
        rows={text.split("\n").length}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && void save(event)}
        placeholder="npm run dev -- --port $CHAUFFEUR_PORT"
        aria-describedby={`${id}-hint`}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="mt-1.5 mb-1 block max-h-40 w-full resize-none rounded-md border border-line-strong bg-bg px-2.5 py-[5px] font-mono text-[12px] leading-[18px] text-fg placeholder:text-faint focus:border-accent/60 focus:outline-none"
        data-testid="run-command-field"
      />
      <p id={`${id}-hint`} className="mb-3 text-muted">
        Use $CHAUFFEUR_PORT: each workspace has its own, so two can run at once. Kept for you, for every workspace with {repo}
        {changes?.keep === "team" ? ", in place of the team's." : "."}
      </p>
      <div className="flex gap-1.5">
        <Button type="submit" variant="primary" size="sm" busy={saving} disabled={!text.trim()}>
          {!saving && <Play size={10} fill="currentColor" />} Save and run
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onBack}>
          Back
        </Button>
      </div>
    </form>
  );
}

function TextButton({ onClick, testId, children }: { onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} className="-mx-1.5 inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-muted hover:bg-hover hover:text-fg">
      {children}
    </button>
  );
}
