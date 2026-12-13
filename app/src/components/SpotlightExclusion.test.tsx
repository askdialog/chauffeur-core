import { expect, spyOn } from "bun:test";
import type { SpotlightStatus } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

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

domTest("the Settings row shows the state, why, and opens the guide on Exclude", import.meta.path, async ({ render, click, until }) => {
  const { client } = await import("@/state/app");
  const { useSpotlight } = await import("@/state/spotlight");
  const { SpotlightGuide, SpotlightSettingsRow } = await import("./SpotlightExclusion");
  let state: SpotlightStatus["state"] = "indexed";
  const call = spyOn(client, "call").mockImplementation(async (method) => {
    if (method === "spotlight.status") return status({ state });
    if (method === "spotlight.exclude") return {};
    throw new Error("Unexpected RPC " + method);
  });
  try {
    await render(<><SpotlightSettingsRow /><SpotlightGuide /></>);
    await until(() => document.querySelector('[data-testid="spotlight-state"]')?.textContent === "Indexes your workspaces and clones");
    expect(document.querySelector('[data-testid="spotlight-row"]')?.textContent).toContain("heats the Mac");
    expect(document.querySelector('[data-testid="spotlight-row"]')?.textContent).toContain("Optional");
    await click('[data-testid="spotlight-exclude"]');
    expect(call.mock.calls.some(([method]) => method === "spotlight.exclude")).toBe(true);
    expect(useSpotlight.getState().guide).toBe(true);
    expect(document.querySelector('[data-testid="spotlight-guide"]')?.textContent).toContain("Search Privacy…");
    expect(document.querySelector('[data-testid="spotlight-guide"]')?.textContent).toContain("“chauffeur” folder");
    expect(document.body.textContent).toContain("skipping is fine");

    state = "excluded";
    await until(() => document.body.textContent?.includes("Done: Spotlight no longer indexes your workspaces.") === true);
    await until(() => !useSpotlight.getState().guide);
    expect(document.querySelector('[data-testid="spotlight-state"]')?.textContent).toBe("Excluded");
    expect(document.querySelector('[data-testid="spotlight-exclude"]')).toBeNull();
  } finally { call.mockRestore(); }
});

domTest("the Settings row is hidden where there is no Spotlight", import.meta.path, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { useSpotlight } = await import("@/state/spotlight");
  const { SpotlightSettingsRow } = await import("./SpotlightExclusion");
  const call = spyOn(client, "call").mockImplementation(async () => status({ state: "unsupported" }));
  try {
    await render(<SpotlightSettingsRow />);
    await until(() => useSpotlight.getState().status?.state === "unsupported");
    expect(document.querySelector('[data-testid="spotlight-row"]')).toBeNull();
  } finally { call.mockRestore(); }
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
