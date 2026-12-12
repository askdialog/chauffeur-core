import { describe, expect, test } from "bun:test";
import type { SpotlightStatus } from "@chauffeur/protocol";
import { folderName, guideSteps, offerExclusion, spotlightLabel, stillChecking } from "./spotlight";

const status = (change: Partial<SpotlightStatus>): SpotlightStatus => ({
  state: "indexed",
  folder: "/Users/me/chauffeur/workspaces",
  offered: false,
  ...change,
});

describe("offerExclusion", () => {
  test("offers it once, only while Spotlight indexes the folder", () => {
    expect(offerExclusion(status({}))).toBe(true);
    expect(offerExclusion(status({ offered: true }))).toBe(false);
  });

  test("never offers it when the folder is excluded, Spotlight is off, the state is unknown or not on a Mac", () => {
    for (const state of ["excluded", "off", "checking", "unsupported"] as const) {
      expect(offerExclusion(status({ state }))).toBe(false);
    }
    expect(offerExclusion(null)).toBe(false);
  });
});

describe("stillChecking", () => {
  test("asks again only while the state is not known yet", () => {
    expect(stillChecking(status({ state: "checking" }))).toBe(true);
    expect(stillChecking(status({}))).toBe(false);
    expect(stillChecking(status({ state: "excluded" }))).toBe(false);
    expect(stillChecking(null)).toBe(false);
  });
});

describe("spotlightLabel", () => {
  test("names each state, and hides the row where there is no Spotlight", () => {
    expect(spotlightLabel("indexed")).toBe("Indexes your workspaces");
    expect(spotlightLabel("excluded")).toBe("Excluded");
    expect(spotlightLabel("off")).toBe("Spotlight is off on this disk");
    expect(spotlightLabel("checking")).toBe("Checking…");
    expect(spotlightLabel("unsupported")).toBeNull();
  });
});

describe("guideSteps", () => {
  test("names the folder to drag as Finder shows it", () => {
    expect(folderName("/Users/me/chauffeur/workspaces/")).toBe("workspaces");
    const steps = guideSteps("/Users/me/chauffeur/workspaces");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain("Search Privacy…");
    expect(steps[1]).toContain("“workspaces”");
  });
});
