import { expect } from "bun:test";
import { domTest } from "@/test/dom";

domTest("New workspace opens with the repos a caller chose, only when it was closed", import.meta.path, async () => {
  const { prefillCreate, useApp } = await import("./app");
  useApp.setState({ createOpen: false, createRepos: null, createPrefill: "" });

  prefillCreate("/grill-project a cart rule", { repos: ["dialog-ecom"] });
  expect(useApp.getState().createOpen).toBe(true);
  expect(useApp.getState().createRepos).toEqual(["dialog-ecom"]);
  expect(useApp.getState().createPrefill).toBe("/grill-project a cart rule");

  // Already open: the prompt is added, the repos the user may have changed are left alone.
  useApp.setState({ createRepos: null });
  prefillCreate("more", { repos: ["dialog-python-api"] });
  expect(useApp.getState().createRepos).toBeNull();
  expect(useApp.getState().createPrefill).toBe("/grill-project a cart rule\n\nmore");
});
