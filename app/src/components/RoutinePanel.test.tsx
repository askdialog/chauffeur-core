import { expect, spyOn } from "bun:test";
import type { RoutineHistory, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const routine: RoutineInfo = {
  id: "routine",
  workspace_id: "workspace",
  version: 3,
  state: "active",
  pending: false,
  last_run: null,
  created_at: "2026-12-10T09:00:00Z",
  next_run_at: "2026-12-11T09:10:00Z",
  error: null,
  refine_chat: null,
  source_chat: null,
  file: "original TOML",
  spec: {
    name: "Review",
    prompt: "Check changes",
    repos: [],
    agent: "claude",
    permission_mode: "auto",
    sessions: [],
    notifications: "every_run",
    notify_on_failure: false,
    schedule: { times: [], days: [], every_minutes: 10 },
  },
};
const workspace = { id: routine.workspace_id, state: "ready" } as WorkspaceInfo;
const history: RoutineHistory = {
  runs: [],
  versions: [{ version: 2, file: "earlier TOML", created_at: routine.created_at }],
};
const body = () => document.body.textContent ?? "";
const file = () => document.querySelector("textarea")?.value;

domTest(
  "notification edits preview a version and keep the draft after a failed save",
  import.meta.path,
  async ({ render, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    const save = deferred<RoutineInfo>();
    const candidate = { ...routine, file: "preview TOML", spec: { ...routine.spec, notifications: "chat_open" as const } };
    let saves = 0;
    const rpc = spyOn(client, "call").mockImplementation(async (method, params) => {
      if (method === "routine.history") return history;
      if (method === "routine.update_settings" && "notify_on_failure" in params) {
        expect(params.expected_version).toBe(3);
        if (params.preview) return candidate;
        if (++saves === 1) throw new Error("disk full");
        return save.promise;
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      expect(body()).toContain("Every 10 minutes");
      await click('[aria-label="Edit notifications"]');
      expect(body()).toContain("Notification examples");
      await click('input[value="chat_open"]');
      await until(() => file() === "preview TOML");
      expect(body()).toContain("No notification");
      await click('[data-testid="routine-save"]');
      await until(() => body().includes("disk full"));
      expect(file()).toBe(candidate.file);
      await click('[data-testid="routine-save"]');
      expect(body()).toContain("Saving…");
      const saved = { ...candidate, version: 4 };
      save.resolve(saved);
      await render(<RoutinePanel workspace={workspace} routine={saved} />);
      await until(() => body().includes("Saved as version 4."));
      expect(file()).toBe("preview TOML");
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "loading and partial history keep successful versions available for restoring",
  import.meta.path,
  async ({ render, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    const response = deferred<RoutineHistory>();
    let attempts = 0;
    const rpc = spyOn(client, "call").mockImplementation(async (method) => {
      if (method !== "routine.history") throw new Error(`Unexpected RPC ${method}`);
      return ++attempts === 1 ? response.promise : history;
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      expect(body()).toContain("Loading versions…");
      response.resolve({ ...history, runs_error: "unavailable" });
      await until(() => body().includes("Could not load runs"));
      await click('[aria-label="Load version 2"]');
      expect(file()).toBe("earlier TOML");
      await click('[role="alert"] button');
      await until(() => body().includes("No run yet"));
      expect(file()).toBe("earlier TOML");
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "an external version invalidates the settings preview without replacing the edit",
  import.meta.path,
  async ({ render, fill, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    const rpc = spyOn(client, "call").mockImplementation(async (method) => {
      if (method === "routine.history") return history;
      if (method === "routine.update_settings") return { ...routine, file: "every_minutes = 15" };
      throw new Error(`Unexpected RPC ${method}`);
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      await click('[aria-label="Edit schedule"]');
      await fill('[aria-label="Minutes between runs"]', "15");
      await until(() => file() === "every_minutes = 15");
      await render(<RoutinePanel workspace={workspace} routine={{ ...routine, version: 4 }} />);
      expect(body()).toContain("Version 4 was saved while you were editing");
      expect(document.querySelector<HTMLButtonElement>('[data-testid="routine-save"]')?.disabled).toBe(true);
      expect(document.querySelector<HTMLInputElement>('[aria-label="Minutes between runs"]')?.value).toBe("15");
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "changing the clock time previews the original weekday schedule and cancel restores the file",
  import.meta.path,
  async ({ render, fill, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    const daily: RoutineInfo = {
      ...routine,
      spec: { ...routine.spec, schedule: { days: ["mon", "fri"], times: ["08:00", "17:00"] } },
    };
    const expected: RoutineInfo["spec"]["schedule"] = { days: ["mon", "fri"], times: ["09:00", "17:00"] };
    const rpc = spyOn(client, "call").mockImplementation(async (method, params) => {
      if (method === "routine.history") return history;
      if (method === "routine.update_settings" && "notify_on_failure" in params) {
        expect(params.preview).toBe(true);
        expect(params.schedule).toEqual(expected);
        return { ...daily, file: "edited local time", next_run_at: "2026-12-11T09:00:00Z" };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={daily} />);
      await click('[aria-label="Edit schedule"]');
      await fill('[aria-label="Time 1"]', "09:00");
      await until(() => file() === "edited local time");
      await click('[aria-label="Cancel settings changes"]');
      expect(file()).toBe(routine.file);
      expect(document.querySelector<HTMLTextAreaElement>("textarea")?.readOnly).toBe(false);
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "a failed version lookup leaves the completed run visible until retry succeeds",
  import.meta.path,
  async ({ render, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    let attempts = 0;
    const rpc = spyOn(client, "call").mockImplementation(async (method) => {
      if (method !== "routine.history") throw new Error(`Unexpected RPC ${method}`);
      const runs: RoutineHistory["runs"] = [
        {
          chat_id: "run",
          closed: false,
          status: "idle",
          trigger: "manual",
          version: 3,
          started_at: routine.created_at,
          last_text: "Review completed.",
        },
      ];
      return ++attempts === 1 ? { runs, versions: [], versions_error: "disk offline" } : { ...history, runs };
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      await until(() => body().includes("Could not load versions"));
      expect(body()).toContain("Review completed.");
      await click('[role="alert"] button');
      await until(() => !!document.querySelector('[aria-label="Load version 2"]'));
      expect(body()).not.toContain("disk offline");
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "a slower preview cannot replace the file for a newer schedule",
  import.meta.path,
  async ({ render, fill, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client } = await import("@/state/app");
    const first = deferred<RoutineInfo>();
    let requests = 0;
    const rpc = spyOn(client, "call").mockImplementation(async (method) => {
      if (method === "routine.history") return history;
      if (method === "routine.update_settings") {
        requests++;
        return requests === 1 ? first.promise : { ...routine, file: "every_minutes = 30" };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      await click('[aria-label="Edit schedule"]');
      await fill('[aria-label="Minutes between runs"]', "15");
      await until(() => requests === 1);
      await fill('[aria-label="Minutes between runs"]', "30");
      await until(() => file() === "every_minutes = 30");
      first.resolve({ ...routine, file: "every_minutes = 15" });
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      expect(file()).toBe("every_minutes = 30");
    } finally {
      rpc.mockRestore();
    }
  },
);

domTest(
  "changing the model previews the next runs' agent and effort and saves only on confirmation",
  import.meta.path,
  async ({ render, click, until }) => {
    const { RoutinePanel } = await import("./RoutinePanel");
    const { client, useApp } = await import("@/state/app");
    const choice = { agent: "codex" as const, model: "gpt", effort: "high" };
    useApp.setState({ models: [], loadout: [{ ...choice, fast: true }] });
    const candidate = { ...routine, file: "new model", spec: { ...routine.spec, ...choice } };
    const requests: boolean[] = [];
    const rpc = spyOn(client, "call").mockImplementation(async (method, params) => {
      if (method === "routine.history") return history;
      if (method === "models.list") return { agents: [] };
      if (method === "routine.update_settings" && "notify_on_failure" in params) {
        expect(params.expected_version).toBe(3);
        expect(params.run_model).toEqual(choice);
        requests.push(!!params.preview);
        return params.preview ? candidate : { ...candidate, version: 4 };
      }
      throw new Error(`Unexpected RPC ${method}`);
    });
    try {
      await render(<RoutinePanel workspace={workspace} routine={routine} />);
      await click('[aria-label="Edit model"]');
      await click('[data-testid="model-picker"]');
      expect(document.querySelector("[data-popover]")?.textContent).not.toContain("Fast");
      await click('[data-popover] [role="option"]');
      await until(() => file() === candidate.file);
      expect(requests).toEqual([true]);
      await click('[data-testid="routine-save"]');
      await until(() => requests.length === 2);
      expect(requests).toEqual([true, false]);
    } finally {
      rpc.mockRestore();
    }
  },
);
