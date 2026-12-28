import { describe, expect, test } from "bun:test";
import type { FailedSetup, ProcessInfo, RunCommand } from "@chauffeur/protocol";
import { findRunMessage, fixSetupMessage, mainRun, outputsOf, plainLine, runLabel, runsOf, runStateText, setupEnding } from "./runCommands";
import { emptyWorkspaceLive, listedProcesses, withProcess, type WorkspaceLive } from "./workspaceLive";

const NOW = Date.parse("2026-12-28T10:00:00Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

const command = (name: string, change: Partial<RunCommand> = {}): RunCommand => ({
  repo: "web",
  name,
  command: `npm run ${name}`,
  default: name === "dev",
  keep: "team",
  ...change,
});
const run = (id: string, name: string, change: Partial<ProcessInfo> = {}): ProcessInfo => ({
  id,
  workspace_id: "w",
  kind: "run",
  repo: name.split(":")[0],
  name,
  command: "npm run it",
  running: true,
  exit_code: null,
  tail: [],
  started_at: ago(5),
  stopped: false,
  ...change,
});
const ended = (exit_code: number, change: Partial<ProcessInfo> = {}): Partial<ProcessInfo> => ({ running: false, exit_code, ended_at: ago(1), ...change });

const live = (commands: RunCommand[], processes: ProcessInfo[]): WorkspaceLive =>
  listedProcesses(emptyWorkspaceLive, { processes, commands, scripts: [] }, []);
const PORTS = { port_base: 41300, port_count: 10 };
const runs = (commands: RunCommand[], processes: ProcessInfo[], now = NOW) => runsOf(live(commands, processes), PORTS, now);
const states = (commands: RunCommand[], processes: ProcessInfo[], now = NOW) =>
  Object.fromEntries(runs(commands, processes, now).map((one) => [one.command.name, one.state]));

describe("what a run is at", () => {
  test("it starts until it answers, then is where it answers", () => {
    expect(states([command("dev")], [])).toEqual({ dev: { at: "idle" } });
    expect(states([command("dev")], [run("1", "web:dev")])).toEqual({ dev: { at: "starting" } });
    expect(states([command("dev")], [run("1", "web:dev", { port_offset: 1 })])).toEqual({ dev: { at: "running", port: 41301 } });
  });

  test("one that answers on another machine has an address only where this one passes its port on", () => {
    const at = (port_offset: number, more: object) => runsOf(live([command("dev")], [run("1", "web:dev", { port_offset })]), { ...PORTS, ...more }, NOW)[0].state;
    const moved = { moved_to: "gpu-box", relayed_ports: [0, 2] };
    expect(at(2, moved)).toEqual({ at: "running", port: 41302 });
    // Another program holds that one here; that machine's block is longer than this one's.
    expect(at(1, moved)).toEqual({ at: "running", port: null });
    expect(at(12, { ...moved, relayed_ports: [12] })).toEqual({ at: "running", port: null });
    expect(at(0, { moved_to: "gpu-box" })).toEqual({ at: "running", port: null });
  });

  test("one that answers nowhere is not said to start for ever", () => {
    expect(states([command("dev")], [run("1", "web:dev", { started_at: ago(31) })])).toEqual({ dev: { at: "running", port: null } });
  });

  test("ended by itself it says why, in its last words; stopped by the user it is as it was", () => {
    const tail = ["starting", "\x1b[31mError: port 5173 is in use\x1b[0m", "  "];
    expect(states([command("dev")], [run("1", "web:dev", ended(1, { tail }))])).toEqual({
      dev: { at: "stopped", failed: true, line: "Error: port 5173 is in use" },
    });
    expect(states([command("dev")], [run("1", "web:dev", ended(0))])).toEqual({ dev: { at: "stopped", failed: false, line: null } });
    expect(states([command("dev")], [run("1", "web:dev", ended(143, { stopped: true }))])).toEqual({ dev: { at: "idle" } });
  });

  test("its last words are the program's, not what a package manager adds to them", () => {
    const said = (...tail: string[]) => (states([command("dev")], [run("1", "web:dev", ended(1, { tail }))]).dev as { line: string | null }).line;
    expect(said("Error: port 5173 is in use", "npm error Lifecycle script `dev` failed with error:", "npm error code 1", "npm notice", "npm notice New major version")).toBe("Error: port 5173 is in use");
    expect(said("Error: no such file", " ELIFECYCLE  Command failed with exit code 1.")).toBe("Error: no such file");
    expect(said("npm error Missing script: \"dve\"", "npm error", "npm error To see a list of scripts, run:")).toBe('npm error Missing script: "dve"');
  });

  test("a stop the user has read is over", () => {
    const state = withProcess(live([command("dev")], [run("1", "web:dev", ended(1))]), "1", { closed: true });
    expect(runsOf(state, PORTS, NOW)[0].state).toEqual({ at: "idle" });
  });

  test("the last run of a command tells, but one that still runs first", () => {
    const [first, second] = [run("1", "web:dev", ended(1)), run("2", "web:dev", { port_offset: 0 })];
    expect(states([command("dev")], [first, second]).dev).toEqual({ at: "running", port: 41300 });
    expect(states([command("dev")], [{ ...second, id: "1" }, { ...first, id: "2" }]).dev).toEqual({ at: "running", port: 41300 });
  });

  test("what runs under a command taken away since can still be stopped; what ended is forgotten", () => {
    const renamed = [run("1", "web:old"), run("2", "web:gone", ended(1))];
    expect(runs([command("dev")], renamed).map((one) => one.command.name)).toEqual(["dev", "old"]);
  });

  test("each repo's default command comes first, the repos staying in their order", () => {
    const commands = [command("admin"), command("dev"), command("api", { repo: "api", default: true }), command("worker")];
    expect(runs(commands, []).map((one) => runLabel(one.command, 2))).toEqual(["web:dev", "web:admin", "web:worker", "api:api"]);
  });

  test("setups are no runs", () => {
    expect(states([], [run("1", "setup web", { kind: "setup" })])).toEqual({});
  });
});

describe("the run the button is about", () => {
  const all = [command("admin"), command("dev"), command("worker")];
  const main = (processes: ProcessInfo[]) => mainRun(runs(all, processes))?.command.name;

  test("the default first, then the last one used", () => {
    expect(main([])).toBe("dev");
    const admin = run("1", "web:admin", ended(0, { stopped: true }));
    expect(main([admin])).toBe("admin");
    expect(main([admin, run("2", "web:worker", ended(1))])).toBe("worker");
    expect(mainRun([])).toBeNull();
    expect(mainRun(runs([command("a"), command("b")], []))?.command.name).toBe("a");
  });

  test("what answers before what only runs, whichever was used last", () => {
    expect(main([run("1", "web:worker"), run("2", "web:admin", ended(1))])).toBe("worker");
    expect(main([run("1", "web:admin"), run("2", "web:dev", { port_offset: 0 }), run("3", "web:worker")])).toBe("dev");
  });

  test("the last one used is known after the daemon started again, though nothing of it is kept", () => {
    const before = live(all, [run("1", "web:worker")]);
    const after = listedProcesses(before, { processes: [], commands: all, scripts: [] }, ["1"]);
    const found = mainRun(runsOf(after, PORTS, NOW));
    expect(found).toMatchObject({ command: { name: "worker" }, state: { at: "idle" } });
  });
});

test("only what runs, or ended by itself, has an output to read", () => {
  const state = live(
    [],
    [
      run("1", "web:dev", ended(1)),
      run("2", "web:dev"),
      run("3", "web:admin", ended(0, { stopped: true })),
      run("4", "web:worker", ended(1)),
      run("5", "setup web", { kind: "setup" }),
    ],
  );
  expect(outputsOf(state).map(({ id }) => id)).toEqual(["2", "4"]);
  expect(outputsOf(withProcess(state, "4", { closed: true })).map(({ id }) => id)).toEqual(["2"]);
});

test("a line reads without its colours, its links and what it wrote over", () => {
  expect(plainLine("\x1b[2K 10%\r 60%\r\x1b[32mdone\x1b[0m \r")).toBe("done");
  expect(plainLine("\x1b]8;;http://localhost:1\x07here\x1b]8;;\x07")).toBe("here");
  expect(plainLine("  plain  ")).toBe("  plain");
});

test("a command is named with its repo only among several", () => {
  expect(runLabel(command("dev"), 1)).toBe("dev");
  expect(runLabel(command("dev"), 2)).toBe("web:dev");
  expect(runStateText({ at: "running", port: 41300 })).toBe("localhost:41300");
  expect(runStateText({ at: "stopped", failed: true, line: "no such file" })).toBe("Stopped: no such file");
});

describe("what the agent is asked", () => {
  test("to find how the repos run, and to start nothing", () => {
    expect(findRunMessage(["web"])).toBe("Find how to run web, and propose the command. Do not start anything.");
    expect(findRunMessage(["web", "api"])).toBe("Find how to run web and api, and propose the commands. Do not start anything.");
  });

  test("to fix a setup, with how it ended and what it said last", () => {
    const setup: FailedSetup = {
      process_id: "p",
      repo: "api",
      command: "uv sync --frozen",
      exit_code: 2,
      started_at: ago(20),
      ended_at: ago(6),
      tail: ["Using CPython 3.12.7", "error: too old"],
      retrying: false,
    };
    expect(fixSetupMessage(setup)).toBe(
      "The setup of api fails in this workspace: `uv sync --frozen` stopped after 14 s, with exit code 2. Its last lines:\n\n" +
        "```\nUsing CPython 3.12.7\nerror: too old\n```\n\nFind why, fix it, and check that the command passes.",
    );
    expect(fixSetupMessage({ ...setup, exit_code: null, tail: [] })).toContain("`uv sync --frozen` was killed after 14 s.\n\nFind why");
    expect(setupEnding(setup)).toBe("stopped after 14 s, with exit code 2");
  });
});
