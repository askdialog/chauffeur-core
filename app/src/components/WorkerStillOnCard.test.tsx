import { expect, mock } from "bun:test";
import type { WorkerInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

// Each domTest runs in a process of its own; the mock is declared there only.
const worker: WorkerInfo = {
  name: "cloud-one",
  instance: "chauffeur-worker-cloud-one",
  project: "acme",
  zone: "europe-west9-a",
  machine_type: "e2-standard-4",
  hourly_usd: 0.1684,
  state: "ready",
  connected: true,
  socket: "/s",
  ssh_host: null,
  ssh_issue: null,
  log: [],
  error: null,
  stop_error: "gcloud is signed out on this Mac: run `gcloud auth login` in a terminal, then retry",
  created_at: "2026-10-26T10:00:00Z",
};
const opened: unknown[][] = [];

const inChild = process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`);
if (inChild) {
  mock.module("@/state/app", () => ({
    openSettings: (...args: unknown[]) => opened.push(args),
    useApp: (select: (state: unknown) => unknown) => select({ workersStillOn: [worker] }),
  }));
}
const { WorkerStillOnCard } = inChild ? await import("./WorkerStillOnCard") : { WorkerStillOnCard: () => null };

domTest("a cloud worker left on shows its cost, why, and the settings, until closed", import.meta.path, async ({ render, click }) => {
  await render(<WorkerStillOnCard />);
  const card = () => document.querySelector('[data-testid="worker-still-on-cloud-one"]');
  expect(card()?.textContent).toContain("$0.17/h");
  expect(card()?.textContent).toContain("gcloud auth login");
  await click('[data-testid="worker-still-on-cloud-one"] button');
  expect(opened).toEqual([[true, "transfer"]]);
  await click('[data-testid="worker-still-on-cloud-one"] button[title="Close"]');
  expect(card()).toBeNull();
});
