import { expect, spyOn } from "bun:test";
import type { UpdateStatus } from "@chauffeur/protocol";
import { deferred, domTest } from "@/test/dom";

const file = import.meta.path;
const status: UpdateStatus = { current: "0.54.1", available: null, phase: "idle", error: null, releases_url: "https://github.com/acme/chauffeur/releases" };

async function setup(answers: Array<UpdateStatus | Error | Promise<UpdateStatus>>) {
  const { client } = await import("@/state/app");
  const { useToasts } = await import("@/state/toasts");
  const { checkForUpdates } = await import("./checkForUpdates");
  spyOn(client, "call").mockImplementation(async () => {
    const answer = answers.shift();
    if (answer instanceof Error || !answer) throw answer ?? new Error("asked once too often");
    return answer;
  });
  useToasts.setState({ toasts: [] });
  return { checkForUpdates, latest: () => useToasts.getState().toasts.at(-1), said: () => useToasts.getState().toasts.map((toast) => toast.message) };
}

domTest("a check that failed says why and offers to check again, never that Chauffeur is up to date", file, async ({ until }) => {
  const { checkForUpdates, latest } = await setup([{ ...status, check_error: "no network" }, new Error("chauffeurd is not reachable"), status]);
  await checkForUpdates();
  expect(latest()).toMatchObject({ level: "error", message: "Could not check for updates: no network" });
  latest()?.action?.run();
  await until(() => latest()?.message === "Could not check for updates: chauffeurd is not reachable");
  latest()?.action?.run();
  await until(() => latest()?.message === "Chauffeur 0.54.1 is up to date.");
  expect(latest()).toMatchObject({ level: "info", action: undefined });
});

domTest("a version found before a check that failed is still offered", file, async () => {
  const { useUpdate } = await import("@/state/update");
  const { checkForUpdates, latest } = await setup([{ ...status, available: "0.55.0", check_error: "no network" }]);
  await checkForUpdates();
  expect(latest()).toBeUndefined();
  expect(useUpdate.getState().status?.available).toBe("0.55.0");
});

domTest("each check takes the place of what the one before said, and an answer that comes after it says nothing", file, async () => {
  const slow = deferred<UpdateStatus>();
  const { checkForUpdates, said } = await setup([{ ...status, check_error: "no network" }, status, { ...status, check_error: "signed out" }, { ...status, available: "0.55.0" }, slow.promise, status]);
  await checkForUpdates();
  expect(said()).toEqual(["Could not check for updates: no network"]);
  await checkForUpdates();
  expect(said()).toEqual(["Chauffeur 0.54.1 is up to date."]);
  await checkForUpdates();
  expect(said()).toEqual(["Could not check for updates: signed out"]);
  // The card says it.
  await checkForUpdates();
  expect(said()).toEqual([]);
  const first = checkForUpdates();
  await checkForUpdates();
  slow.resolve({ ...status, check_error: "no answer within 120 seconds" });
  await first;
  expect(said()).toEqual(["Chauffeur 0.54.1 is up to date."]);
});
