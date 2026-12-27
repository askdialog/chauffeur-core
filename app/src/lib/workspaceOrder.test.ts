import { describe, expect, test } from "bun:test";
import type { RoutineInfo, SectionInfo, WorkspaceInfo, WorktreeInfo } from "@chauffeur/protocol";
import {
  canEnterSection,
  dropPlace,
  foldedIndicator,
  reviewIndicator,
  headingDropPlace,
  neighbourOf,
  orderedWorkspaces,
  sectionsFor,
  sectionDropBefore,
  shownRows,
  sidebarGroups,
  visibleRows,
} from "./workspaceOrder";

const ws = (id: string, created: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, created_at: `2026-10-16T${created}:00Z`, state: "ready", pinned: false, parent_id: null, ...more }) as WorkspaceInfo;
const byId = (...list: WorkspaceInfo[]) => Object.fromEntries(list.map((w) => [w.id, w]));

describe("workspace order", () => {
  test("a workspace being archived has left the sidebar for the archived list", () => {
    const all = byId(ws("a", "10:00"), ws("b", "11:00", { state: "archiving" }), ws("c", "09:00", { state: "archived" }));
    expect(orderedWorkspaces(all, false).map((r) => r.workspace.id)).toEqual(["a"]);
    expect(orderedWorkspaces(all, true).map((r) => r.workspace.id)).toEqual(["b", "c"]);
  });

  test("archives are newest archived first regardless of creation, pins, positions or parent", () => {
    const all = byId(
      ws("parent", "11:00", { state: "archived", pinned: true, position: 100, archived_at: "2026-10-28T12:00:00Z" }),
      ws("child", "08:00", { state: "archived", parent_id: "parent", archived_at: "2026-10-29T12:00:00Z" }),
      ws("middle", "09:00", { state: "archived", archived_at: "2026-10-29T10:00:00Z", section_id: "api" }),
      ws("legacy", "12:00", { state: "archived", archived_at: null }),
    );
    expect(orderedWorkspaces(all, true).map((r) => [r.workspace.id, r.depth])).toEqual([
      ["child", 0], ["middle", 0], ["parent", 0], ["legacy", 0],
    ]);
  });

  test("the selection goes to the next workspace, else the one above, never to a child leaving too", () => {
    // Newest first: c, b (with its child b1), a.
    const all = byId(ws("a", "08:00"), ws("b", "09:00"), ws("b1", "09:30", { parent_id: "b" }), ws("c", "10:00"));
    expect(neighbourOf(all, "b")).toBe("a");
    expect(neighbourOf(all, "a")).toBe("b1");
    expect(neighbourOf(all, "c")).toBe("b");
    expect(neighbourOf(byId(ws("a", "08:00")), "a")).toBeNull();
  });

  test("a workspace already out of the list keeps the selection", () => {
    expect(neighbourOf(byId(ws("a", "08:00"), ws("b", "09:00", { state: "archiving" })), "b")).toBeUndefined();
  });
});

describe("moving workspaces in the sidebar", () => {
  test("a repository group accepts only the workspace's exact set of active repos", () => {
    const section = { id: "shop", name: "Shop", folded: false, repos: ["api", "acme/web"] };
    const repo = (name: string, origin: WorktreeInfo["origin"] = "workspace", removed = false): WorktreeInfo => ({
      id: name, repo: name, origin, removed, path: "", branch: "", base_commit: null, base_branch: "main", group: null,
    });
    const canJoin = (...worktrees: WorktreeInfo[]) => canEnterSection(ws("w", "10:00", { worktrees }), section);
    expect(canJoin(repo("web"), repo("api"), repo("scratch", "agent"), repo("old", "workspace", true))).toBe(true);
    expect(canJoin(repo("api"))).toBe(false);
    expect(canJoin(repo("api"), repo("other"))).toBe(false);
    expect(canJoin(repo("api"), repo("web"), repo("other"))).toBe(false);
    expect(canEnterSection(ws("w", "10:00", { state: "creating", worktrees: [repo("api"), repo("web")] }), section)).toBe(false);
  });

  const all = () =>
    byId(
      ws("p", "07:00", { pinned: true, position: 9 }),
      ws("a", "08:00", { position: 3 }),
      ws("b", "09:00", { position: 2 }),
      ws("b1", "09:30", { parent_id: "b", position: 5 }),
      ws("c", "10:00", { position: 1 }),
    );

  test("the user's order wins over the creation date; children stay under their parent", () => {
    expect(orderedWorkspaces(all(), false).map((r) => r.workspace.id)).toEqual(["p", "a", "b", "b1", "c"]);
  });

  test("dropped above a row, below it, or on a child's row", () => {
    expect(dropPlace(all(), "b", false)).toEqual({ before: "b", pinned: false, section: null });
    expect(dropPlace(all(), "a", true)).toEqual({ before: "b", pinned: false, section: null });
    expect(dropPlace(all(), "c", true)).toEqual({ before: null, pinned: false, section: null });
    expect(dropPlace(all(), "b1", false)).toEqual({ before: "c", pinned: false, section: null });
    // Below the last pinned one: last of the pinned, not above the first unpinned.
    expect(dropPlace(all(), "p", true)).toEqual({ before: null, pinned: true, section: null });
  });
});

describe("sections", () => {
  const section = (id: string, folded = false): SectionInfo => ({ id, name: id.toUpperCase(), folded });
  // Pinned p (filed in api, shown in Pinned); api holds a (with its child a1) and b; web holds w;
  // c and d in no section; z is filed in a section that no longer exists.
  const all = () =>
    byId(
      ws("p", "07:00", { pinned: true, position: 9, section_id: "api" }),
      ws("a", "08:00", { position: 3, section_id: "api" }),
      ws("a1", "08:30", { parent_id: "a", position: 8 }),
      ws("b", "09:00", { position: 2, section_id: "api" }),
      ws("w", "09:10", { position: 7, section_id: "web" }),
      ws("c", "10:00", { position: 6 }),
      ws("d", "10:30", { position: 1 }),
      ws("z", "11:00", { position: 5, section_id: "gone" }),
      ws("x", "06:00", { position: 10, section_id: "api", state: "archived" }),
    );
  const sections = (foldApi = false) => [section("api", foldApi), section("web"), section("empty")];
  const ids = (rows: { workspace: WorkspaceInfo }[]) => rows.map((r) => r.workspace.id);

  test("pinned first, then each section in its order, then the others; children under their parent", () => {
    expect(ids(orderedWorkspaces(all(), false, sections()))).toEqual(["p", "a", "a1", "b", "w", "c", "z", "d"]);
    // The archived list is not sectioned.
    expect(ids(orderedWorkspaces(all(), true, sections()))).toEqual(["x"]);
  });

  test("the groups: Pinned, every section even empty, then Workspaces", () => {
    const groups = sidebarGroups(all(), sections());
    expect(groups.map((g) => [g.key, ids(g.rows)])).toEqual([
      ["pinned", ["p"]],
      ["api", ["a", "a1", "b"]],
      ["web", ["w"]],
      ["empty", []],
      ["workspaces", ["c", "z", "d"]],
    ]);
    // Nothing pinned: no Pinned group; Workspaces is always there.
    expect(sidebarGroups(byId(ws("c", "10:00")), []).map((g) => g.key)).toEqual(["workspaces"]);
  });

  test("review conversations are not sidebar rows; Reviews tells when one works or needs input", () => {
    const withReviews = byId(
      ws("a", "10:00"),
      ws("r1", "11:00", { daily_review_date: "2026-11-14", section_id: "api", activity: "working" }),
      ws("r2", "12:00", { daily_review_date: "2026-11-13", state: "archived" }),
      ws("r3", "13:00", { daily_review_date: "2026-11-15", weekly_review: true, section_id: "api" }),
    );
    expect(sidebarGroups(withReviews, sections()).map((g) => [g.key, ids(g.rows)])).toEqual([
      ["api", []],
      ["web", []],
      ["empty", []],
      ["workspaces", ["a"]],
    ]);
    expect(ids(visibleRows(sidebarGroups(withReviews, sections())))).toEqual(["a"]);
    expect(reviewIndicator(withReviews)).toEqual({ working: true, needsInput: false });
    expect(reviewIndicator(byId(ws("a", "10:00", { activity: "working" })))).toEqual({ working: false, needsInput: false });
  });

  test("⌘1–9 follow the rows shown: a folded section is skipped", () => {
    expect(ids(visibleRows(sidebarGroups(all(), sections())))).toEqual(["p", "a", "a1", "b", "w", "c", "z", "d"]);
    expect(ids(visibleRows(sidebarGroups(all(), sections(true))))).toEqual(["p", "w", "c", "z", "d"]);
  });

  test("a folded section still tells when one of its workspaces works or needs input", () => {
    const rows = (...list: WorkspaceInfo[]) => list.map((workspace) => ({ workspace, depth: 0 }));
    expect(foldedIndicator(rows(ws("a", "08:00", { activity: "idle" })))).toEqual({ working: false, needsInput: false });
    expect(
      foldedIndicator(rows(ws("a", "08:00", { activity: "working" }), ws("b", "09:00", { activity: "needs_input" }))),
    ).toEqual({ working: true, needsInput: true });
    // A background subagent counts once its agent's turn ended.
    expect(foldedIndicator(rows(ws("a", "08:00", { activity: "idle", running_tasks: 1 })))).toEqual({ working: true, needsInput: false });
    // Only a ready workspace's agents count.
    expect(foldedIndicator(rows(ws("a", "08:00", { activity: "working", state: "creating" })))).toEqual({
      working: false,
      needsInput: false,
    });
  });

  test("dropped on a row, a workspace joins that row's section; on a heading, the top of its group", () => {
    expect(dropPlace(all(), "b", false, sections())).toEqual({ before: "b", pinned: false, section: "api" });
    // Below the last of a section: last of it, not above the next section's first.
    expect(dropPlace(all(), "b", true, sections())).toEqual({ before: null, pinned: false, section: "api" });
    expect(dropPlace(all(), "a1", false, sections())).toEqual({ before: "b", pinned: false, section: "api" });
    expect(dropPlace(all(), "c", false, sections())).toEqual({ before: "c", pinned: false, section: null });
    expect(headingDropPlace(all(), "api", sections())).toEqual({ before: "a", pinned: false, section: "api" });
    expect(headingDropPlace(all(), "empty", sections())).toEqual({ before: null, pinned: false, section: "empty" });
    expect(headingDropPlace(all(), "workspaces", sections())).toEqual({ before: "c", pinned: false, section: null });
    expect(headingDropPlace(all(), "pinned", sections())).toEqual({ before: "p", pinned: true, section: null });
  });

  test("a section dropped on another's heading goes above it, or below it", () => {
    expect(sectionDropBefore(sections(), "web", false)).toBe("web");
    expect(sectionDropBefore(sections(), "web", true)).toBe("empty");
    expect(sectionDropBefore(sections(), "empty", true)).toBeNull();
  });

  test("the selection goes to the next workspace in the sidebar's order", () => {
    expect(neighbourOf(all(), "b", sections())).toBe("w");
    expect(neighbourOf(all(), "w", sections())).toBe("c");
  });
});

describe("automations and reviews, which have a page of their own", () => {
  const section = (id: string, more: Partial<SectionInfo> = {}): SectionInfo => ({ id, name: id, folded: false, ...more });
  // The daemon files the reviews in "reviews" and the automations in "automations", under its own names; the others are the user's.
  const sections = [section("web"), section("reviews", { name: "Daily reviews", reviews: true }), section("automations", { name: "Routines" }), section("empty")];
  const all = (...more: WorkspaceInfo[]) =>
    byId(
      ws("site", "08:00", { section_id: "web" }),
      ws("daily", "09:00", { section_id: "reviews", daily_review_date: "2026-12-26" }),
      ws("triage", "10:00", { section_id: "automations" }),
      ws("digest", "10:30", { section_id: "automations" }),
      ws("other", "11:00"),
      ...more,
    );
  const routines = Object.fromEntries(["triage", "digest"].map((id) => [id, { id, workspace_id: id } as RoutineInfo]));
  const ids = (rows: { workspace: WorkspaceInfo }[]) => rows.map((r) => r.workspace.id);
  const shown = (workspaces: Record<string, WorkspaceInfo>, given?: Record<string, RoutineInfo>, listed = sections) =>
    sidebarGroups(workspaces, listed, given).map((g) => [g.key, ids(g.rows)]);
  /** The sections, some of them changed by the user. */
  const with_ = (changes: Record<string, Partial<SectionInfo>>) => sections.map((one) => ({ ...one, ...changes[one.id] }));

  test("are no rows, and the sections that held only them are gone; the user's own stay, even empty", () => {
    expect(shown(all(), routines)).toEqual([
      ["web", ["site"]],
      ["empty", []],
      ["workspaces", ["other"]],
    ]);
  });

  test("an automation or a review the user pinned is a row again, its section still gone", () => {
    const pinned = all(ws("digest", "10:30", { section_id: "automations", pinned: true }), ws("daily", "09:00", { section_id: "reviews", daily_review_date: "2026-12-26", pinned: true }));
    expect(shown(pinned, routines)).toEqual([
      ["pinned", ["digest", "daily"]],
      ["web", ["site"]],
      ["empty", []],
      ["workspaces", ["other"]],
    ]);
    // All of them pinned, or put away: it is no more the user's for that.
    const none = all(...["triage", "digest"].map((id) => ws(id, "10:00", { section_id: "automations", pinned: true })));
    expect(shown(none, routines).map(([key]) => key)).toEqual(["pinned", "web", "empty", "workspaces"]);
    const away = all(...["triage", "digest"].map((id) => ws(id, "10:00", { section_id: "automations", state: "archived" })));
    expect(shown(away, routines).map(([key]) => key)).toEqual(["web", "empty", "workspaces"]);
  });

  test("a section that also holds the user's workspaces stays, as any other", () => {
    const mixed = all(
      ws("notes", "12:00", { section_id: "reviews" }),
      // A workspace one of the automations made.
      ws("fix", "12:30", { section_id: "automations", parent_id: "triage" }),
    );
    expect(shown(mixed, routines)).toEqual([
      ["web", ["site"]],
      ["reviews", ["notes"]],
      ["automations", ["fix"]],
      ["empty", []],
      ["workspaces", ["other"]],
    ]);
  });

  test("the workspaces an automation made stay though they were folded under it: nothing would unfold them", () => {
    const made = all(ws("fix", "12:30", { section_id: "automations", parent_id: "triage" }));
    const folded = new Set(["triage"]);
    expect(ids(visibleRows(sidebarGroups(made, sections, routines), folded))).toEqual(["site", "fix", "other"]);
    // Pinned, it is there to unfold them.
    const pinned = { ...made, triage: { ...made.triage!, pinned: true } };
    expect(ids(visibleRows(sidebarGroups(pinned, sections, routines), folded))).toEqual(["triage", "site", "other"]);
  });

  test("a section of the user's stays though it holds nothing but automations, even all of them", () => {
    const moved = all(...["triage", "digest"].map((id) => ws(id, "10:00", { section_id: "empty" })));
    expect(shown(moved, routines).map(([key]) => key)).toEqual(["web", "automations", "empty", "workspaces"]);
  });

  test("one of the daemon's sections the user renamed or gave default repos is theirs: it stays, even empty", () => {
    const keys = (changes: Record<string, Partial<SectionInfo>>) => shown(all(), routines, with_(changes)).map(([key]) => key);
    expect(keys({ automations: { repos: ["shop"] } })).toEqual(["web", "automations", "empty", "workspaces"]);
    expect(keys({ automations: { name: "Every morning" }, reviews: { name: "Retros" } })).toEqual(["web", "reviews", "automations", "empty", "workspaces"]);
    // The daemon takes a section the user made for its own, whatever its case.
    expect(keys({ automations: { name: "routines" }, reviews: { name: "daily reviews" } })).toEqual(["web", "empty", "workspaces"]);
  });

  test("a section the user named as the daemon would shows until something is filed there", () => {
    const mine = with_({ reviews: { reviews: undefined } });
    expect(shown(byId(ws("other", "11:00")), {}, mine).map(([key]) => key)).toEqual(["web", "reviews", "automations", "empty", "workspaces"]);
  });

  test("one being made is no row either: until it is ready, its workspace is known by its name and where it is filed", () => {
    const making = ws("new", "12:00", { slug: "routine-new", state: "creating", section_id: "automations" });
    expect(shown(byId(ws("other", "11:00"), making), {})).toEqual([["web", []], ["empty", []], ["workspaces", ["other"]]]);
    // Ready and no automation's, it is a workspace like the others: its automation was deleted.
    expect(shown(byId({ ...making, state: "ready" }), {})).toContainEqual(["automations", ["new"]]);
    // A workspace the user makes is a row from the start, whatever its name, even for one of an automation's.
    for (const section_id of [null, "web"]) {
      const cleanup = { ...making, slug: "routine-cleanup", section_id };
      expect(shown(byId(cleanup), {})).toContainEqual([section_id ?? "workspaces", ["new"]]);
      expect(neighbourOf(byId(ws("site", "11:00", { section_id }), cleanup), "site", sections, {})).toBe("new");
    }
    const own = ws("own", "12:00", { slug: "own", state: "creating" });
    const child = ws("child", "12:30", { slug: "routine-child", state: "creating", parent_id: "triage", section_id: "automations" });
    expect(shown(all(own, child), routines)).toContainEqual(["automations", ["child"]]);
    expect(shown(all(own, child), routines)).toContainEqual(["workspaces", ["own", "other"]]);
  });

  test("a client that does not say which are automations shows them as before", () => {
    expect(shown(all())).toEqual([
      ["web", ["site"]],
      ["reviews", []],
      ["automations", ["digest", "triage"]],
      ["empty", []],
      ["workspaces", ["other"]],
    ]);
    const making = ws("new", "12:00", { slug: "routine-new", state: "creating", section_id: "automations" });
    expect(shown(byId(making))).toContainEqual(["automations", ["new"]]);
  });

  test("a workspace moves to a section that shows; the one it is in is told, shown or not", () => {
    const workspaces = all(ws("digest", "10:30", { section_id: "automations", pinned: true }));
    const offered = (id: string) => sectionsFor(workspaces[id]!, { workspaces, sections, routines }).map((one) => one.id);
    expect(offered("other")).toEqual(["web", "empty"]);
    expect(offered("site")).toEqual(["web", "empty"]);
    expect(offered("digest")).toEqual(["web", "automations", "empty"]);
  });

  test("⌘1–9 count the rows shown only", () => {
    expect(ids(visibleRows(sidebarGroups(all(), sections, routines)))).toEqual(["site", "other"]);
  });

  test("archiving a workspace never leads to one the sidebar does not show", () => {
    expect(neighbourOf(all(), "site", sections, routines)).toBe("other");
    expect(neighbourOf(all(), "other", sections, routines)).toBe("site");
    // An automation's own workspace, archived while shown, gives way to a row too.
    expect(neighbourOf(all(), "triage", sections, routines)).toBe("other");
    const { other: _, ...rest } = all();
    expect(neighbourOf(rest, "site", sections, routines)).toBeNull();
    // Pinned, it is a row like the others.
    expect(neighbourOf({ ...rest, digest: ws("digest", "10:30", { pinned: true }) }, "site", sections, routines)).toBe("digest");
  });
});

describe("collapsed parents", () => {
  const all = () => byId(ws("a", "08:00"), ws("b", "09:00"), ws("b1", "09:30", { parent_id: "b" }), ws("b2", "09:40", { parent_id: "b" }), ws("c", "10:00"));

  test("the children of a collapsed parent are left out; the parent and the others stay", () => {
    const rows = orderedWorkspaces(all(), false);
    const ids = (list: typeof rows) => list.map((r) => r.workspace.id);
    expect(ids(shownRows(rows, new Set(["b"])))).toEqual(ids(rows).filter((id) => id !== "b1" && id !== "b2"));
    expect(shownRows(rows, new Set()).map((r) => r.workspace.id)).toEqual(rows.map((r) => r.workspace.id));
  });

  test("⌘1–9 skip the folded children", () => {
    const groups = sidebarGroups(all(), []);
    expect(visibleRows(groups, new Set(["b"])).map((r) => r.workspace.id)).not.toContain("b1");
    expect(visibleRows(groups).map((r) => r.workspace.id)).toContain("b1");
  });
});
