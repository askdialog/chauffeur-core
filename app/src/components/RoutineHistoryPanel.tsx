import type { RoutineHistory, RoutineInfo, RoutineRun } from "@chauffeur/protocol";
import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { errorMessage } from "@/lib/rpc";
import { whenText } from "@/lib/routines";
import { client, useApp } from "@/state/app";
import { Button, cx, Spinner } from "./ui";

const STATUS: Record<string, string> = {
  starting: "starting",
  idle: "done",
  working: "working",
  needs_input: "waits for you",
  error: "failed",
  closed: "closed",
};

function ReadError({ label, error, retry }: { label: string; error: string; retry: () => void }) {
  return (
    <p role="alert" className="flex items-center gap-2 text-danger">
      Could not load {label}. {error}{" "}
      <Button size="xs" onClick={retry}>
        Retry
      </Button>
    </p>
  );
}

export function RoutineHistoryPanel({
  routine,
  openRun,
  load,
  locked,
}: {
  routine: RoutineInfo;
  openRun: (run: RoutineRun) => void;
  load: (file: string) => void;
  locked: boolean;
}) {
  const [history, setHistory] = useState<RoutineHistory | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((n) => n + 1);
  // A run's chat changing status (it ends, it asks) shows in its row.
  const runStatuses = useApp((s) =>
    Object.values(s.chats)
      .filter((chat) => chat.workspace_id === routine.workspace_id)
      .map((chat) => `${chat.id}:${chat.status}:${chat.closed}`)
      .join(","),
  );

  useEffect(() => {
    let current = true;
    setError("");
    client.call("routine.history", { routine: routine.id }).then(
      (result) => {
        if (current) setHistory(result);
      },
      (reason) => {
        if (current) setError(errorMessage(reason));
      },
    );
    return () => {
      current = false;
    };
  }, [routine.id, routine.version, routine.last_run?.chat_id, runStatuses, attempt]);
  const runError = error || history?.runs_error;
  const versionError = error || history?.versions_error;
  const now = new Date();
  return (
    <div className="flex flex-col gap-5 text-[12px] text-muted">
      <section className="flex flex-col gap-1">
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-faint">Runs</h3>
        {runError ? (
          <ReadError label="runs" error={runError} retry={retry} />
        ) : history == null ? (
          <p role="status">
            <Spinner /> Loading runs…
          </p>
        ) : history.runs.length === 0 ? (
          <p className="text-[12px] text-muted">No run yet: run it by hand, then tell its refining chat what was wrong.</p>
        ) : (
          history.runs.map((run) => (
            <button
              key={run.chat_id}
              type="button"
              disabled={run.status === null}
              onClick={() => openRun(run)}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-hover disabled:opacity-60"
            >
              <span className="w-32 shrink-0 text-fg">{whenText(run.started_at, now)}</span>
              <span className="w-24 shrink-0 text-muted">{run.trigger === "manual" ? "by hand" : run.trigger === "retry" ? "retried" : "on schedule"}</span>
              <span className="w-10 shrink-0 text-faint">v{run.version}</span>
              <span
                className={cx(
                  "shrink-0",
                  run.status === "needs_input" ? "text-attention" : run.status === "error" ? "text-danger" : "text-muted",
                )}
              >
                {run.status === null ? "deleted" : STATUS[run.status]}
              </span>
              {run.last_text && <span className="min-w-0 flex-1 truncate text-faint">{run.last_text}</span>}
            </button>
          ))
        )}
      </section>

      <section className="flex flex-col gap-1">
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-faint">Versions</h3>
        {versionError && <ReadError label="versions" error={versionError} retry={retry} />}
        {!history && !versionError && (
          <p role="status">
            <Spinner /> Loading versions…
          </p>
        )}
        {history && !versionError && !history.versions.length && <p>No versions available.</p>}
        {history?.versions.map((version) => (
          <div key={version.version} className="flex items-center gap-2 px-2 py-1 text-[12.5px]">
            <span className="w-10 shrink-0 text-fg">v{version.version}</span>
            <span className="flex-1 text-muted">{whenText(version.created_at, now)}</span>
            {version.version !== routine.version && (
              <Button
                variant="ghost"
                size="xs"
                disabled={locked}
                aria-label={`Load version ${version.version}`}
                onClick={() => load(version.file)}
                title="Put this version in the editor; save to make it current"
              >
                <RotateCcw size={10} /> Load
              </Button>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}
