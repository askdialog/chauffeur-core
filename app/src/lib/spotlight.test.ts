import { describe, expect, test } from "bun:test";
import type { SpotlightStatus } from "@chauffeur/protocol";
import { folderName, guideSteps, offerExclusion, spotlightText, stillChecking } from "./spotlight";

const status = (change: Partial<SpotlightStatus>): SpotlightStatus => ({
  state: "indexed",
  folder: "/Users/me/chauffeur",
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

describe("spotlightText", () => {
  test("says when there is nothing to do, and leaves the line to its button while Spotlight indexes the folder", () => {
    expect(spotlightText("indexed")).toBeNull();
    expect(spotlightText("excluded")).toContain("leaves your workspaces alone");
    expect(spotlightText("off")).toContain("off on this disk");
    expect(spotlightText("checking")).toBe("Checking…");
  });
});

describe("guideSteps", () => {
  test("names the folder to drag as Finder shows it", () => {
    expect(folderName("/Users/me/chauffeur/")).toBe("chauffeur");
    const steps = guideSteps("/Users/me/chauffeur");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain("Search Privacy…");
    expect(steps[1]).toContain("“chauffeur”");
  });
});
