// A workspace's log: what Chauffeur did to it, and its scripts, each with its output folded under its line
// (docs/adr/run-button-replaces-processes.md). A setup or a clean-up that runs is stopped from here, and a
// setup run again.

import type { WorkspaceInfo } from "@chauffeur/protocol";
import { ChevronRight, RotateCw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { LogEntry, ProcessView } from "@/lib/workspaceLive";
import { failed, logLines, scriptEnding, setupsToRunAgain } from "@/lib/workspaceLog";
import { retrySetup, stopRun } from "@/state/run";
import { useWorkspaceSelector, useWorkspaceSession } from "@/state/session";
import { OutputLines } from "./run/ScriptOutput";
import { Button, cx, Modal } from "./ui";

/** `unfold` is a script whose output shows at once. */
export function WorkspaceLog({ workspace, unfold, onClose }: { workspace: WorkspaceInfo; unfold?: string; onClose: () => void }) {
  const session = useWorkspaceSession(workspace.id);
  const log = useWorkspaceSelector(session, (s) => s.log);
  const processes = useWorkspaceSelector(session, (s) => s.processes);
  const processOrder = useWorkspaceSelector(session, (s) => s.processOrder);
  const live = useWorkspaceSelector(session, (s) => s.live);
  const lines = logLines({ log, processes, processOrder });
  const again = setupsToRunAgain({ processes, processOrder });
  return (
    <Modal open onClose={onClose} title="Workspace log" width={680}>
      {lines.length === 0 ? (
        <div className="text-[12px] text-faint">{live ? "Nothing logged yet." : "Loading…"}</div>
      ) : (
        <div className="space-y-0.5 font-mono text-[11.5px]" data-testid="workspace-log">
          {lines.map((line) =>
            line.kind === "said" ? (
              <Said key={line.entry.key} entry={line.entry} />
            ) : (
              <Script key={line.process.id} process={line.process} workspace={workspace} again={again.has(line.process.id)} unfolded={line.process.id === unfold} />
            ),
          )}
        </div>
      )}
    </Modal>
  );
}

/** What Chauffeur told, alone: as the workspace is created. */
export function LogList({ entries, empty }: { entries: LogEntry[]; empty: string }) {
  if (entries.length === 0) return <div className="text-[12px] text-faint">{empty}</div>;
  return (
    <div className="space-y-0.5 font-mono text-[11.5px]">
      {entries.map((entry) => (
        <Said key={entry.key} entry={entry} />
      ))}
    </div>
  );
}

const TONES: Record<LogEntry["level"], string> = { warning: "text-attention", error: "text-danger", state: "text-fg", progress: "text-muted" };

function Said({ entry }: { entry: LogEntry }) {
  return (
    <div className={cx("flex gap-2", TONES[entry.level])}>
      <Time at={entry.ts} />
      <span className="selectable">{entry.message}</span>
    </div>
  );
}

/** `again`: it is a setup that can run again. */
function Script({ process, workspace, again, unfolded }: { process: ProcessView; workspace: WorkspaceInfo; again: boolean; unfolded: boolean }) {
  const [open, setOpen] = useState(unfolded);
  const [busy, setBusy] = useState(false);
  const act = async (action: Promise<void>) => {
    setBusy(true);
    await action;
    setBusy(false);
  };
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (unfolded) row.current?.scrollIntoView({ block: "nearest" });
  }, [unfolded]);
  return (
    <div ref={row} data-script={process.id}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((shown) => !shown)}
          aria-expanded={open}
          title={process.command}
          className={cx("flex min-w-0 flex-1 items-center gap-2 rounded text-left hover:bg-hover", failed(process) ? "text-danger" : "text-fg")}
        >
          {process.startedAt && <Time at={process.startedAt} />}
          <span className="min-w-0 truncate">
            {process.name} {scriptEnding(process)}
          </span>
          <ChevronRight size={12} className={cx("shrink-0 text-faint transition-transform", open && "rotate-90")} />
        </button>
        {process.running ? (
          <Button size="xs" variant="secondary" busy={busy} onClick={() => void act(stopRun(process, workspace.id))}>
            {!busy && <Square size={8} fill="currentColor" />} Stop
          </Button>
        ) : (
          again &&
          process.repo &&
          workspace.state === "ready" && (
            <Button size="xs" variant="secondary" busy={busy} onClick={() => void act(retrySetup(workspace.id, { process_id: process.id, repo: process.repo! }))}>
              {!busy && <RotateCw size={9} />} Run again
            </Button>
          )
        )}
      </div>
      {open && <OutputLines process={process} name={process.name} className="my-1 max-h-[300px] rounded-md border border-line" />}
    </div>
  );
}

const Time = ({ at }: { at: string }) => <span className="shrink-0 text-faint">{new Date(at).toLocaleTimeString()}</span>;
