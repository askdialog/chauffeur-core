import { expect } from "bun:test";
import type { RoutineFindInfo, RoutineSuggestion } from "@chauffeur/protocol";
import { act } from "react";
import { automationDaemon, routineOf } from "@/test/automationDaemon";
import { domTest } from "@/test/dom";

domTest("Find automations is as tall as what it shows, and proposes once there is something to", import.meta.path, async ({ render }) => {
  const nothing: RoutineFindInfo = { running: null, last_ended_at: null, last_error: null, last_found: null, suggestions: [] };
  const { useApp } = await automationDaemon({ state: { findRoutinesShown: true, routineFind: nothing, models: [], loadout: [] } });
  const { FindRoutinesDialog } = await import("./FindRoutinesDialog");
  await render(<FindRoutinesDialog />);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const cards = () => [...dialog.querySelectorAll("[data-suggestion]")].map((card) => card.getAttribute("data-suggestion"));
  expect(dialog.style.height).toBe("");
  expect(cards()).toEqual([]);

  const suggestion = { id: "s", state: "new", why: "Asked four mornings.", spec: routineOf("Errors of the night").spec, file: "", requests: [], created_at: "2026-12-28T08:00:00Z" } as RoutineSuggestion;
  await act(async () => useApp.setState({ routineFind: { ...nothing, last_found: 1, suggestions: [suggestion] } }));
  expect(cards()).toEqual(["Errors of the night"]);
});
