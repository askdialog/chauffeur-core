import { describe, expect, test } from "bun:test";
import { type Screen, shownWorkspace, workspaceInFront } from "./workspaceInFront";

const screen = (more: Partial<Screen> = {}): Screen => ({
  selectedId: "selected",
  page: null,
  officeShown: false,
  officeChat: null,
  linearMapShown: false,
  brandEditor: null,
  sidebarOver: null,
  covered: false,
  ...more,
});
const beside = { officeShown: true, officeChat: { workspace: "visited" } };

describe("the workspace before the user", () => {
  test("is the one selected, or none", () => {
    expect(workspaceInFront(screen())).toBe("selected");
    expect(workspaceInFront(screen({ selectedId: null }))).toBeNull();
  });

  test("in the Office, is the one whose chat is open beside the scene, whatever is selected", () => {
    expect(workspaceInFront(screen({ officeShown: true }))).toBeNull();
    expect(workspaceInFront(screen(beside))).toBe("visited");
    // Kept from the last visit, that chat shows nowhere else.
    expect(workspaceInFront(screen({ officeChat: beside.officeChat }))).toBe("selected");
  });

  test("is none while anything is over it, in the Office too", () => {
    const covers: Array<Partial<Screen>> = [
      { page: "inbox" },
      { linearMapShown: true },
      { brandEditor: { brand: "b", name: "Shop", chat: "c", workspace: "brands" } },
      { sidebarOver: "list" },
      { sidebarOver: { card: "update-card" } },
      { covered: true },
    ];
    for (const cover of covers) {
      expect([cover, workspaceInFront(screen(cover))]).toEqual([cover, null]);
      expect([cover, workspaceInFront(screen({ ...beside, ...cover }))]).toEqual([cover, null]);
    }
  });
});

test("the sidebar's row that stands out is the page's workspace, though something is over it", () => {
  expect(shownWorkspace(screen({ sidebarOver: "list", covered: true }))).toBe("selected");
  expect(shownWorkspace(screen({ page: "inbox" }))).toBeNull();
  expect(shownWorkspace(screen(beside))).toBe("visited");
});
