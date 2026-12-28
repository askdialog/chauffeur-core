import { expect, spyOn } from "bun:test";
import type { SpotlightStatus } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";
import { drawn, settingsWindow } from "@/test/settingsWindow";

const status = (change: Partial<SpotlightStatus> = {}): SpotlightStatus => ({
  state: "indexed",
  folder: "/Users/me/chauffeur",
  offered: false,
  ...change,
});

domTest("the suggestion after a creation shows once, says why, and Not now never brings it back", import.meta.path, async ({ render, click }) => {
  const { client } = await import("@/state/app");
  const { suggestSpotlightExclusion, useSpotlight } = await import("@/state/spotlight");
  const { SpotlightSuggestion } = await import("./SpotlightExclusion");
  let offered = false;
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "spotlight.status") return status({ offered });
    if (method === "spotlight.dismiss") { offered = true; return {}; }
    throw new Error("Unexpected RPC " + method);
  });
  try {
    await render(<SpotlightSuggestion />);
    await suggestSpotlightExclusion();
    await render(<SpotlightSuggestion />);
    const card = document.querySelector('[data-testid="spotlight-suggestion"]');
    expect(card?.textContent).toContain("heats the Mac");
    expect(card?.textContent).toContain("won't find files inside your workspaces and clones");
    expect(card?.textContent).toContain("Fine to skip");
    expect(offered).toBe(true);
    await click('[data-testid="spotlight-suggestion-skip"]');
    expect(document.querySelector('[data-testid="spotlight-suggestion"]')).toBeNull();

    await suggestSpotlightExclusion();
    expect(useSpotlight.getState().suggestion).toBe(false);
    expect(call.mock.calls.filter(([method]) => method === "spotlight.status")).toHaveLength(1);
  } finally { call.mockRestore(); }
});

domTest("no suggestion while the folder is excluded or its state is not known yet", import.meta.path, async () => {
  const { client } = await import("@/state/app");
  const { suggestSpotlightExclusion, useSpotlight } = await import("@/state/spotlight");
  let state: SpotlightStatus["state"] = "excluded";
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "spotlight.status") return status({ state });
    throw new Error("Unexpected RPC " + method);
  });
  try {
    await suggestSpotlightExclusion();
    expect(useSpotlight.getState().suggestion).toBe(false);
    state = "checking";
    await suggestSpotlightExclusion();
    expect(useSpotlight.getState().suggestion).toBe(false);
    expect(call.mock.calls.some(([method]) => method === "spotlight.dismiss")).toBe(false);
  } finally { call.mockRestore(); }
});

domTest("Settings opens the guide while Spotlight indexes the folder, and says so once there is nothing to do", import.meta.path, async (dom) => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  const { client } = await import("@/state/app");
  const { useSpotlight } = await import("@/state/spotlight");
  const { SpotlightGuide } = await import("./SpotlightExclusion");
  const daemon = await settingsWindow(dom, { link: "spotlight-row", answers: { "spotlight.status": status(), "spotlight.exclude": {} }, beside: <SpotlightGuide /> });
  const line = () => document.querySelector('[data-setting="spotlight-row"]');
  await dom.until(() => !!line()?.querySelector("button"));
  await dom.click('button[data-testid="spotlight-row"]');
  expect(client.call).toHaveBeenCalledWith("spotlight.exclude", {});
  const guide = document.querySelector('[data-testid="spotlight-guide"]')?.textContent;
  for (const said of ["Search Privacy…", "“chauffeur” folder", "heats the Mac"]) expect(guide).toContain(said);
  expect(document.body.textContent).toContain("skipping is fine");
  daemon.answers["spotlight.status"] = status({ state: "excluded" });
  await dom.until(() => document.body.textContent?.includes("Done: Spotlight no longer indexes your workspaces.") === true);
  await dom.until(() => !useSpotlight.getState().guide);
  expect([line()?.textContent, line()?.querySelector("button")]).toEqual(["Lighten SpotlightDone: Spotlight leaves your workspaces alone.", null]);
});

domTest("Settings speaks of Spotlight on a Mac only", import.meta.path, async (dom) => {
  Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
  await settingsWindow(dom, { link: "daemon-port" });
  expect(document.querySelector('[data-testid="settings-content"] h2')?.textContent).toBe("This computer");
  expect(drawn()).not.toContain("spotlight-row");
});

domTest("the onboarding step shows only while indexed, counts as the offer, and Skip hides it", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { SpotlightOnboarding } = await import("./SpotlightExclusion");
  let dismissed = 0;
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "spotlight.status") return status({ offered: dismissed > 0 });
    if (method === "spotlight.dismiss") { dismissed += 1; return {}; }
    throw new Error("Unexpected RPC " + method);
  });
  try {
    await render(<SpotlightOnboarding />);
    await until(() => document.querySelector('[data-testid="spotlight-onboarding"]') !== null);
    const step = document.querySelector('[data-testid="spotlight-onboarding"]')?.textContent ?? "";
    expect(step).toContain("Optional");
    expect(step).toContain("heats the Mac");
    expect(step).toContain("Skipping is fine");
    expect(dismissed).toBe(1);
    await click('[data-testid="spotlight-onboarding-skip"]');
    expect(document.querySelector('[data-testid="spotlight-onboarding"]')).toBeNull();
  } finally { call.mockRestore(); }
});
