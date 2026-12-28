import { describe, expect, test } from "bun:test";
import type { ProcessInfo } from "@chauffeur/protocol";
import { emptyWorkspaceLive, mergeProcessList } from "./workspaceLive";
import { failed, logLines, scriptEnding } from "./workspaceLog";

const script = (id: string, more: Partial<ProcessInfo> = {}): ProcessInfo => ({
  id,
  workspace_id: "w",
  kind: "setup",
  repo: "web",
  name: "setup web",
  command: "npm ci",
  running: false,
  exit_code: 0,
  tail: [],
  started_at: "2026-12-28T10:00:01Z",
  ended_at: "2026-12-28T10:00:15Z",
  stopped: false,
  ...more,
});
const view = (process: ProcessInfo) => mergeProcessList(emptyWorkspaceLive, [process]).processes[process.id];

describe("how a script went", () => {
  const cases: [string, Partial<ProcessInfo>, string, boolean][] = [
    ["it passed", {}, "passed in 14 s", false],
    ["it failed", { exit_code: 2 }, "failed after 14 s, with exit code 2", true],
    ["it was killed", { exit_code: null }, "failed after 14 s", true],
    ["someone stopped it", { exit_code: 143, stopped: true }, "was stopped", false],
    ["it runs", { running: true, exit_code: null, ended_at: undefined }, "runs…", false],
    ["an older daemon ran it, which did not say when", { started_at: undefined, ended_at: undefined }, "passed", false],
  ];
  for (const [when, more, said, bad] of cases) {
    test(when, () => {
      expect(scriptEnding(view(script("1", more)))).toBe(said);
      expect(failed(view(script("1", more)))).toBe(bad);
    });
  }
});

test("a run command that ended by itself without a failure is not said to have passed", () => {
  expect(scriptEnding(view(script("1", { kind: "run" })))).toBe("ended after 14 s");
  expect(scriptEnding(view(script("1", { kind: "run", exit_code: 1 })))).toBe("failed after 14 s, with exit code 1");
});

test("scripts come among what was said, at the time they started; a run command once it ended, being in Terminal until then", () => {
  const said = (key: string, ts: string) => ({ key, seq: null, ts, message: key, level: "progress" as const });
  const ran = [
    script("setup"),
    script("runs", { kind: "run", running: true, exit_code: null, ended_at: undefined }),
    script("ran", { kind: "run", started_at: "2026-12-28T10:00:02.500Z", stopped: true }),
    script("archive", { kind: "archive", started_at: "2026-12-28T10:00:03Z" }),
  ];
  const live = mergeProcessList({ ...emptyWorkspaceLive, log: [said("created", "2026-12-28T10:00:00Z"), said("ready", "2026-12-28T10:00:02Z")] }, ran);
  expect(logLines(live).map((line) => (line.kind === "said" ? line.entry.key : line.process.id))).toEqual(["created", "setup", "ready", "ran", "archive"]);
});
