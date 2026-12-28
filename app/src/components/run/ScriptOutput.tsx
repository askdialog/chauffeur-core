// A script's output, read only: the tab of a run command in Terminal, and what a setup said in the
// workspace's log.

import { Lock } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { relativeTime } from "@/lib/format";
import { plainLine } from "@/lib/runCommands";
import { type ProcessView, processLines } from "@/lib/workspaceLive";
import { cx } from "../ui";
import { useNow } from "../useNow";

/** Following its end, unless the user went back up. */
export function OutputLines({ process, name, className }: { process: ProcessView; name: string; className?: string }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lines = useMemo(() => processLines(process.output), [process.output]);
  useEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={scroller}
      role="log"
      aria-label={`Output of ${name}`}
      tabIndex={0}
      onScroll={({ currentTarget: at }) => (stick.current = at.scrollHeight - at.scrollTop - at.clientHeight < 40)}
      className={cx("overflow-auto bg-[var(--terminal-bg)] px-3.5 py-2.5 font-mono text-[11.5px] leading-[18px] text-[#d4d4d8] selectable", className)}
      data-testid="script-output"
    >
      <div className="mb-2 break-all whitespace-pre-wrap text-faint">$ {process.command}</div>
      {lines.length === 0 ? (
        <span className="text-faint">{process.running ? "Waiting for output…" : process.closed ? "Its output is no longer kept." : "No output."}</span>
      ) : (
        lines.map(({ stream, line }, index) => (
          <div key={index} className={cx("break-all whitespace-pre-wrap", stream === "stderr" && "text-[#f5a3a3]")}>
            {plainLine(line) || " "}
          </div>
        ))
      )}
    </div>
  );
}

/** A run command's output, as a tab of Terminal shows it. */
export function RunOutput({ process, name }: { process: ProcessView; name: string }) {
  const now = useNow(60_000);
  const when = process.running ? `Started ${relativeTime(process.startedAt, now)}` : `Stopped ${relativeTime(process.endedAt, now)}${process.exitCode ? `, with exit code ${process.exitCode}` : ""}`;
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-bg px-3.5 text-[12px] text-muted">
        <Lock size={12} className="shrink-0" />
        <span className="truncate">Output of {name}, read only</span>
        <span className="ml-auto shrink-0">{when}</span>
      </div>
      <OutputLines process={process} name={name} className="min-h-0 flex-1" />
    </div>
  );
}
