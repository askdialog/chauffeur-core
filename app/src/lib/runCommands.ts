// What the Run button of a workspace's header is about (docs/adr/run-button-replaces-processes.md):
// the commands that run its repos, each with what its last run is at, the one the button takes, and
// what the agent is asked. Pure.

import type { FailedSetup, RunCommand, WorkspaceInfo } from "@chauffeur/protocol";
import { formatDuration, names } from "./format";
import { type ProcessView, processLines, type WorkspaceLive } from "./workspaceLive";

export type RunState =
  | { at: "idle" }
  | { at: "starting" }
  /** `port` is where it opens in this machine's browser; null for what serves nothing there. */
  | { at: "running"; port: number | null }
  /** It ended by itself; `failed` unless it said that all went well. */
  | { at: "stopped"; failed: boolean; line: string | null };

/** A command and its last run; `used` ranks it among the workspace's runs, -1 when it never ran. */
export type Run = { command: RunCommand; process: ProcessView | null; used: number; state: RunState };

/** How long a script that answers nowhere is said to start: it may well serve nothing. */
const STARTING_MS = 30_000;

/** A run command's name in its workspace, as `chauffeur ps` gives it. */
export const runKey = ({ repo, name }: Pick<RunCommand, "repo" | "name">): string => `${repo}:${name}`;

/** The repos in their order, each starting with the command it runs by default. */
function inOrder(commands: RunCommand[]): RunCommand[] {
  const repos = [...new Set(commands.map(({ repo }) => repo))];
  return [...commands].sort((a, b) => repos.indexOf(a.repo) - repos.indexOf(b.repo) || Number(b.default) - Number(a.default));
}

type Ports = Pick<WorkspaceInfo, "port_base" | "port_count" | "moved_to" | "relayed_ports">;

export function runsOf(live: Pick<WorkspaceLive, "commands" | "processes" | "processOrder">, ports: Ports, now: number): Run[] {
  const runs = new Map<string, Run>();
  for (const command of inOrder(live.commands ?? [])) runs.set(runKey(command), { command, process: null, used: -1, state: { at: "idle" } });
  live.processOrder.forEach((id, used) => {
    const process = live.processes[id];
    const { kind, name, repo, running } = process;
    if (kind !== "run" || repo === null) return;
    const known = runs.get(name);
    // Taken away or renamed while it runs, a command can still be stopped.
    if (!known && !running) return;
    if (known?.process?.running && !running) return;
    const command = known?.command ?? { repo, name: name.slice(repo.length + 1), command: process.command, default: false, keep: "me" };
    runs.set(name, { command, process, used, state: stateOf(process, ports, now) });
  });
  return [...runs.values()];
}

function stateOf(process: ProcessView, ports: Ports, now: number): RunState {
  if (!process.running) {
    if (process.stopped || process.closed) return { at: "idle" };
    return { at: "stopped", failed: process.exitCode !== 0, line: lastLine(process) };
  }
  if (process.portOffset !== null) return { at: "running", port: portHere(process.portOffset, ports) };
  const starting = process.startedAt !== null && now - Date.parse(process.startedAt) < STARTING_MS;
  return starting ? { at: "starting" } : { at: "running", port: null };
}

/**
 * Where a place of the workspace's port block opens here. None when the workspace runs on another machine and this
 * one does not pass that port on: another program may hold it, and Open would show that one.
 */
function portHere(offset: number, { port_base, port_count, moved_to, relayed_ports }: Ports): number | null {
  return offset < port_count && (!moved_to || relayed_ports?.includes(offset)) ? port_base + offset : null;
}

/** The one the button is about: the first that answers, or that runs; else the last one used; else the first. */
export function mainRun(runs: Run[]): Run | null {
  const running = runs.filter(({ process }) => process?.running);
  const answers = running.find(({ state }) => state.at === "running" && state.port !== null);
  const last = runs.filter(({ used }) => used >= 0).sort((a, b) => b.used - a.used)[0];
  return answers ?? running[0] ?? last ?? runs.find(({ command }) => command.default) ?? runs[0] ?? null;
}

/** A command as the user reads it: with its repo only where the workspace has others. */
export const runLabel = (command: RunCommand, repos: number): string => (repos > 1 ? runKey(command) : command.name);

/** What a run is at, in a few words. */
export function runStateText(state: RunState): string {
  switch (state.at) {
    case "idle":
      return "Not running";
    case "starting":
      return "Starting…";
    case "running":
      return state.port === null ? "Running" : `localhost:${state.port}`;
    case "stopped":
      return state.line ? `Stopped: ${state.line}` : "Stopped";
  }
}

/** The runs whose output is to be read: what runs, and what ended by itself until the user closes it. */
export const outputsOf = (live: Pick<WorkspaceLive, "processes" | "processOrder">): ProcessView[] =>
  latestRuns(live).filter((process) => process.running || !(process.stopped || process.closed));

/** The last run of each command, and all that still run, in the order they started. */
function latestRuns({ processes, processOrder }: Pick<WorkspaceLive, "processes" | "processOrder">): ProcessView[] {
  const runs = processOrder.map((id) => processes[id]).filter(({ kind, repo }) => kind === "run" && repo !== null);
  return runs.filter((run, index) => run.running || !runs.slice(index + 1).some((later) => later.name === run.name));
}

/** What a terminal does with a line rather than show it: colours, links, a title. */
// eslint-disable-next-line no-control-regex
const CODES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)/g;

/** A line of output as it reads without a terminal: what was written over is gone. */
export function plainLine(line: string): string {
  const text = line.replace(CODES, "").trimEnd();
  return text.slice(text.lastIndexOf("\r") + 1);
}

/** What a package manager adds once the script it ran failed: not why it did. */
const AFTERWORD = /^(npm (notice|warn|error|ERR!)|ELIFECYCLE\b|error Command failed with exit code|info Visit https:\/\/yarnpkg|error: script .* exited with code)/;

/**
 * The last line that says something, before what a package manager adds; when it says all there is, a script
 * it does not have, what it says first.
 */
function lastLine({ output }: ProcessView): string | null {
  const lines = processLines(output).map(({ line }) => plainLine(line).trim()).filter(Boolean);
  return lines.findLast((line) => !AFTERWORD.test(line)) ?? lines.find((line) => /^npm (error|ERR!) \S/.test(line)) ?? lines.at(-1) ?? null;
}

/** What the agent is asked for the repos nothing runs yet. */
export const findRunMessage = (repos: string[]): string =>
  `Find how to run ${names(repos)}, and propose the command${repos.length > 1 ? "s" : ""}. Do not start anything.`;

/** How a setup ended, after its command: `stopped after 14 s, with exit code 2`. */
export function setupEnding({ exit_code, started_at, ended_at }: Pick<FailedSetup, "exit_code" | "started_at" | "ended_at">): string {
  const lasted = formatDuration(Date.parse(ended_at) - Date.parse(started_at));
  return exit_code === null ? `was killed after ${lasted}` : `stopped after ${lasted}, with exit code ${exit_code}`;
}

/** What the agent is asked of a setup that failed in its workspace. */
export function fixSetupMessage(setup: FailedSetup): string {
  const said = setup.tail.length > 0 ? ` ${setup.tail.length > 1 ? "Its last lines" : "Its last line"}:\n\n\`\`\`\n${setup.tail.join("\n")}\n\`\`\`` : "";
  return `The setup of ${setup.repo} fails in this workspace: \`${setup.command}\` ${setupEnding(setup)}.${said}\n\nFind why, fix it, and check that the command passes.`;
}
