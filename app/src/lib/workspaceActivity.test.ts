import { expect, test } from "bun:test";
import { shownActivity } from "./workspaceActivity";

test("a workspace whose agent left a task running still shows working", () => {
  expect(shownActivity({ activity: "idle", running_tasks: 1 })).toBe("working");
  expect(shownActivity({ activity: "error", running_tasks: 2 })).toBe("working");
  // A request waits for the user whatever else runs.
  expect(shownActivity({ activity: "needs_input", running_tasks: 1 })).toBe("needs_input");
});

test("without such a task, it shows what its agents' turns do", () => {
  for (const activity of ["idle", "working", "needs_input", "error"] as const) {
    expect(shownActivity({ activity, running_tasks: 0 })).toBe(activity);
  }
});
