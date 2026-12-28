// The workspace's log as it reads: what Chauffeur told, and the scripts, each at the time it started: setups and
// clean-ups, and the run commands that ended, whose output Terminal no longer has. Pure.

import { formatDuration } from "./format";
import type { LogEntry, ProcessView, WorkspaceLive } from "./workspaceLive";

export type LogLine = { kind: "said"; entry: LogEntry } | { kind: "script"; process: ProcessView };

const timeOf = (line: LogLine): number => Date.parse((line.kind === "said" ? line.entry.ts : line.process.startedAt) ?? "") || 0;

export function logLines({ log, processes, processOrder }: Pick<WorkspaceLive, "log" | "processes" | "processOrder">): LogLine[] {
  const said = log.map((entry): LogLine => ({ kind: "said", entry }));
  const scripts = processOrder.map((id) => processes[id]).filter(({ kind, running }) => kind !== "run" || !running);
  return [...said, ...scripts.map((process): LogLine => ({ kind: "script", process }))].sort((a, b) => timeOf(a) - timeOf(b));
}

export const failed = ({ running, stopped, exitCode }: ProcessView): boolean => !running && !stopped && exitCode !== 0;

/** How a script went, after its name: `passed in 14 s`, `failed after 14 s, with exit code 2`. */
export function scriptEnding(process: ProcessView): string {
  const { kind, running, stopped, exitCode, startedAt, endedAt } = process;
  if (running) return "runs…";
  const lasted = startedAt && endedAt ? formatDuration(Date.parse(endedAt) - Date.parse(startedAt)) : null;
  if (stopped) return "was stopped";
  if (exitCode === 0 && kind === "run") return lasted ? `ended after ${lasted}` : "ended";
  if (exitCode === 0) return lasted ? `passed in ${lasted}` : "passed";
  return `failed${lasted ? ` after ${lasted}` : ""}${exitCode === null ? "" : `, with exit code ${exitCode}`}`;
}

/** The last setup of each worktree, which can run again; none that ended before the daemon last started, but one that failed. */
export const setupsToRunAgain = ({ processes, processOrder }: Pick<WorkspaceLive, "processes" | "processOrder">): Set<string> =>
  new Set(new Map(processOrder.map((id) => processes[id]).filter(({ kind, closed }) => kind === "setup" && !closed).map(({ id, name }) => [name, id])).values());
