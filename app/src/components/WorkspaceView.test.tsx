import { expect, spyOn } from "bun:test";
import type { PrInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import type { WorkspaceSession } from "@/state/session";
import { domTest } from "@/test/dom";

domTest("asked for by hand, a forge that does not answer is said until it does, whatever is read meanwhile", import.meta.path, async ({ render, click }) => {
  const { client } = await import("@/state/app");
  const { usePrStatus } = await import("./WorkspaceView");
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  let cut = true;
  spyOn(client, "call").mockImplementation(async () => ({
    prs: [{ repo: "web", read_failure: cut ? { error: "no network", since: new Date().toISOString() } : undefined } as PrInfo],
  }));
  let readAgain = () => {};
  const later = globalThis.setTimeout;
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => (ms < 10_000 ? later(run, ms) : ((readAgain = run), 0))) as typeof setTimeout);
  const workspace = { id: "w", state: "ready", explore: false } as WorkspaceInfo;
  const session = { state: { turnsEnded: 0 }, subscribe: () => () => {} } as unknown as WorkspaceSession;
  function Header() {
    const { error, refresh } = usePrStatus(workspace, session);
    return <button onClick={refresh}>{error ?? "nothing"}</button>;
  }
  const says = () => document.querySelector("button")!.textContent;
  await render(<Header />);
  expect(says()).toBe("nothing");
  await click("button");
  expect(says()).toBe("no network");
  await act(async () => readAgain());
  expect(says()).toBe("no network");
  cut = false;
  await act(async () => readAgain());
  expect(says()).toBe("nothing");
  cut = true;
  await act(async () => readAgain());
  expect(says()).toBe("nothing");
});
