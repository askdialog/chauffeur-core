import { describe, expect, test } from "bun:test";
import type { RoutineInfo, SectionInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { initials, railTiles, tileState } from "./rail";
import { sidebarGroups } from "./workspaceOrder";

const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, title: null, created_at: "2026-12-27T10:00:00Z", state: "ready", activity: "idle", running_tasks: 0, unread: false, pinned: false, parent_id: null, section_id: null, ...more }) as WorkspaceInfo;

describe("which workspaces keep a tile", () => {
  const section = (id: string, folded = false): SectionInfo => ({ id, name: id, folded });
  /** The rail of these workspaces, listed from the first to the last within their group. */
  const rail = (list: WorkspaceInfo[], { shown = null, sections = [], routines = {}, still = null }: { shown?: string | null; sections?: SectionInfo[]; routines?: Record<string, RoutineInfo>; still?: string[] | null } = {}) => {
    const workspaces = Object.fromEntries(list.map((w, index) => [w.id, { ...w, position: list.length - index }]));
    const { tiles, others } = railTiles(sidebarGroups(workspaces, sections, routines), shown, still);
    return [...tiles.map(({ row }) => row?.workspace.id ?? null), others];
  };

  test("the pinned ones, those that wait, work or were not seen, and the one shown; the others are counted", () => {
    const all = [
      ws("quiet"),
      ws("waits", { activity: "needs_input" }),
      ws("works", { activity: "working" }),
      ws("unseen", { unread: true }),
      ws("open"),
      ws("pinned", { pinned: true }),
      ws("rested"),
    ];
    expect(rail(all, { shown: "open" })).toEqual(["pinned", "waits", "works", "unseen", "open", 2]);
    // Beside a page, no workspace is the one shown.
    expect(rail(all)).toEqual(["pinned", "waits", "works", "unseen", 3]);
  });

  test("one at work after its turn, or being created, works; one that stopped on an error keeps its tile until seen", () => {
    expect(rail([ws("subagent", { running_tasks: 1 }), ws("new", { state: "creating" }), ws("quiet")])).toEqual(["subagent", "new", 1]);
    expect(rail([ws("failed", { activity: "error", unread: true }), ws("looked-at", { activity: "error" })])).toEqual(["failed", 1]);
  });

  test("one whose archive failed keeps its tile, seen or not, until it is dealt with", () => {
    expect(rail([ws("stuck", { state: "cleanup_failed" }), ws("quiet")])).toEqual(["stuck", 1]);
  });

  test("in the sidebar's order, folded or not: what waits in a folded section, or under a folded parent, has a tile", () => {
    const all = [
      ws("loose", { unread: true }),
      ws("api", { section_id: "back", unread: true }),
      ws("web", { section_id: "front", activity: "needs_input" }),
      ws("parent", { section_id: "front" }),
      ws("child", { parent_id: "parent", activity: "working" }),
      ws("first", { pinned: true, section_id: "back" }),
    ];
    expect(rail(all, { sections: [section("front", true), section("back")] })).toEqual(["first", "web", "child", "api", "loose", 1]);
  });

  test("never what Automations shows, even waiting or shown, unless the user pinned it", () => {
    const routines = Object.fromEntries(["triage", "digest"].map((id) => [id, { id, workspace_id: id } as RoutineInfo]));
    const all = [
      ws("triage", { activity: "needs_input" }),
      ws("digest", { pinned: true }),
      ws("review", { daily_review_date: "2026-12-26", unread: true }),
      ws("kept", { daily_review_date: "2026-12-20", pinned: true }),
      ws("mine"),
    ];
    expect(rail(all, { routines, shown: "triage" })).toEqual(["digest", "kept", 1]);
  });

  test("while nothing may move, the tiles are as they were: none comes, goes or changes place", () => {
    const all = [ws("comes", { activity: "needs_input" }), ws("first", { unread: true }), ws("rested"), ws("gone", { state: "archived" })];
    // The one that left the sidebar leaves its place empty; the others the sidebar lists are counted.
    expect(rail(all, { still: ["rested", "gone", "first"] })).toEqual(["rested", null, "first", 1]);
    expect(rail(all)).toEqual(["comes", "first", 1]);
  });

  test("archived ones, and those on their way there, are not counted", () => {
    expect(rail([ws("gone", { state: "archived", unread: true }), ws("going", { state: "archiving", pinned: true }), ws("here")])).toEqual([1]);
  });
});

describe("a tile's letters", () => {
  const letters = (title: string, slug = "price-filter") => initials({ title, slug });

  test("the first letters of the first two words, or the first two of a single one", () => {
    expect(letters("Price filter ignores discounts")).toBe("PF");
    expect(letters("Checkout")).toBe("CH");
    expect(letters("x")).toBe("X");
    expect(letters("3D viewer")).toBe("3V");
    // Not named yet, a workspace shows its folder's name.
    expect(initials({ title: null, slug: "price-filter" })).toBe("PF");
  });

  test("accents are kept, however they are typed", () => {
    expect(letters("Éditeur à états")).toBe("ÉÉ");
    expect(letters("e\u0301te\u0301")).toBe("E\u0301T");
    expect(letters("Ünïcode")).toBe("ÜN");
  });

  test("articles and prepositions are passed over, in French and in English", () => {
    expect(letters("Le filtre par prix ignore les remises")).toBe("FP");
    expect(letters("Refaire la page d'une commande")).toBe("RP");
    expect(letters("Comprendre la boutique")).toBe("CB");
    expect(letters("L’export de la semaine")).toBe("ES");
    expect(letters("A\u0300 l'arrêt depuis lundi")).toBe("AD");
    expect(letters("The state of the cart")).toBe("SC");
    expect(letters("Checkout on one page")).toBe("CO");
    expect(initials({ title: null, slug: "fix-the-cart" })).toBe("FC");
    // One word left: its first two letters. None: the name as it is.
    expect(letters("Le panier")).toBe("PA");
    expect(letters("À la une")).toBe("ÀL");
    // What only looks like one is a word.
    expect(letters("A/B test du panier")).toBe("AB");
  });

  test("emoji and punctuation are skipped, and an apostrophe does not cut a word", () => {
    expect(letters("🚀 Launch the shop")).toBe("LS");
    expect(letters("👩‍💻 (draft) — landing page")).toBe("DL");
    expect(letters("1️⃣ ℹ️ Docs")).toBe("DO");
    expect(letters("Don't retry")).toBe("DR");
    expect(letters("L’export échoue")).toBe("EÉ");
  });

  test("other scripts, and a name without a letter", () => {
    expect(letters("価格フィルター")).toBe("価格");
    expect(letters("🚀🚀")).toBe("PF");
  });
});

describe("what a tile says its workspace is at", () => {
  const says = (more: Partial<WorkspaceInfo>) => tileState(ws("w", more));

  test("it waits, works, stopped on an error or was not seen, as its row's dot says; nothing at rest", () => {
    expect(says({ activity: "needs_input" })).toEqual({ mark: "waits", text: "Waits for you" });
    expect(says({ activity: "working" })).toEqual({ mark: "works", text: "Working" });
    expect(says({ running_tasks: 2 })).toEqual({ mark: "works", text: "Working" });
    expect(says({ activity: "error" })).toEqual({ mark: "failed", text: "Stopped on an error" });
    expect(says({ unread: true })).toEqual({ mark: "unseen", text: "Not seen" });
    expect(says({})).toBeNull();
  });

  test("what it is at comes before its not being seen", () => {
    for (const [activity, mark] of [["needs_input", "waits"], ["working", "works"], ["error", "failed"]] as const) {
      expect(says({ activity, unread: true })?.mark).toBe(mark);
    }
  });

  test("being created, or left by an archive that failed", () => {
    expect(says({ state: "creating" })).toEqual({ mark: "works", text: "Being created" });
    expect(says({ state: "cleanup_failed", unread: true })).toEqual({ mark: "failed", text: "Could not be archived" });
  });
});
