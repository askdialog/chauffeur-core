import { describe, expect, test } from "bun:test";
import type { RoutineInfo, SectionInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { defaultRepos, ownRepos, repo } from "@/test/repos";
import { type RepoChoice, ticketOf, toggledRepo, withoutReposFrom, withReposFrom } from "./newWorkspace";
import {
  draftSection,
  matchingSection,
  offeredSections,
  sectionMismatch,
  sectionName,
  sectionNameProblem,
  sectionNote,
  sectionReposNote,
  withExactRepos,
  withSection,
} from "./newWorkspaceSection";

const section = (name: string, repos?: string[], more: Partial<SectionInfo> = {}): SectionInfo => ({ id: `id-${name}`, name, folded: false, repos, ...more });
const ws = (id: string, more: Partial<WorkspaceInfo> = {}) =>
  ({ id, slug: id, created_at: "2026-12-27T10:00:00Z", state: "ready", pinned: false, parent_id: null, section_id: null, ...more }) as WorkspaceInfo;
const byId = (...list: WorkspaceInfo[]) => Object.fromEntries(list.map((w) => [w.id, w]));

// The main organization is acme: its repos are named without it.
const repos = [repo("shop-web"), repo("shop-api"), repo("analytics"), { ...repo("storybook"), key: "other/storybook", owner: "other", full_name: "other/storybook" }];
const link = (choice: RepoChoice, ticket: string, named: string[]) => withReposFrom(choice, ticket, named, repos);
const toggle = (choice: RepoChoice, name: string) => toggledRepo(choice, name, repos);
const checkout = section("Checkout", ["shop-web", "shop-api"]);
const analytics = section("analytics", ["analytics"]);
const manual = section("Later");

describe("the sections offered for a new workspace", () => {
  test("follow the sidebar's order, with the number of workspaces its headings show", () => {
    const workspaces = byId(
      ws("a", { section_id: "id-Later" }),
      ws("child", { parent_id: "a", section_id: "id-Later" }),
      ws("pinned", { section_id: "id-Later", pinned: true }),
      ws("archived", { section_id: "id-Checkout", state: "archived" }),
      ws("loose"),
    );
    expect(offeredSections(workspaces, [manual, checkout], {})).toEqual([
      { section: manual, workspaces: 2 },
      { section: checkout, workspaces: 0 },
    ]);
  });

  test("leave out those the daemon files its own workspaces in", () => {
    const routine = { id: "r", workspace_id: "morning" } as RoutineInfo;
    const sections = [
      section("Reviews, renamed", undefined, { reviews: true }),
      section("Routines"),
      section("REVIEW fixes"),
      manual,
    ];
    const workspaces = byId(ws("morning", { section_id: "id-Routines" }));
    expect(offeredSections(workspaces, sections, { r: routine }).map((s) => s.section.name)).toEqual(["Later"]);
    // Renamed, it is the user's: the sidebar shows it, and it is offered.
    const renamed = { ...section("Routines"), name: "Every morning" };
    expect(offeredSections(workspaces, [renamed, manual], { r: routine }).map((s) => s.section.name)).toEqual(["Every morning", "Later"]);
  });
});

test("a draft asking for a new section takes the one its failed creation left to another workspace", () => {
  const asked = { kind: "new", name: "Payments" } as const;
  expect(draftSection(asked, [checkout])).toEqual(asked);
  expect(draftSection(asked, [checkout, section("payments", ["shop-api"])])).toEqual({ kind: "section", id: "id-payments", name: "payments" });
  expect(draftSection({ kind: "none" }, [checkout])).toEqual({ kind: "none" });
  expect(draftSection(null, [checkout])).toBeNull();
});

describe("the section whose repos match", () => {
  test("is the first with exactly the chosen repos, whatever their order, case and owner prefix", () => {
    const twin = section("Twin", ["acme/shop-api", "Shop-Web"]);
    expect(matchingSection([manual, checkout, twin], ["shop-api", "shop-web"], repos)).toBe(checkout);
    expect(matchingSection([manual, twin, checkout], ["shop-api", "shop-web"], repos)).toBe(twin);
    expect(matchingSection([checkout], ["shop-web", "ACME/shop-api"], repos)).toBe(checkout);
  });

  test("is none for a part of its repos, for more, for no repo at all and for a manual section", () => {
    expect(matchingSection([manual, checkout], ["shop-web"], repos)).toBeNull();
    expect(matchingSection([manual, checkout], ["shop-web", "shop-api", "analytics"], repos)).toBeNull();
    expect(matchingSection([manual, checkout, section("Emptied", [])], [], repos)).toBeNull();
  });

  test("tells apart two owners' repos of the same name, as the daemon does", () => {
    expect(matchingSection([section("Theirs", ["other/storybook"])], ["storybook"], repos)).toBeNull();
    expect(matchingSection([section("Theirs", ["other/storybook"])], ["other/storybook"], repos)?.name).toBe("Theirs");
  });
});

describe("the repos a repository section refuses", () => {
  test("are named with the ones it lacks, and how to make them fit", () => {
    expect(sectionMismatch(checkout, ["shop-web", "analytics"], repos)).toEqual({
      reason: "Checkout takes exactly shop-web and shop-api",
      fix: "add shop-api and remove analytics",
    });
    expect(sectionMismatch(checkout, ["shop-web", "shop-api", "analytics", "other/storybook"], repos)?.fix).toBe("remove analytics and other/storybook");
    expect(sectionMismatch(checkout, [], repos)?.fix).toBe("add shop-web and shop-api");
    expect(sectionMismatch(section("Storefront", ["acme/shop-web"]), ["analytics"], repos)?.reason).toBe("Storefront takes shop-web alone");
    // The sidebar names a repository's own section after it.
    expect(sectionMismatch(section("shop-web", ["shop-web"]), ["analytics"], repos)?.reason).toBe("shop-web takes its own repo alone");
  });

  test("count twice when named twice, as the daemon counts them, and the one click leaves one of each", () => {
    for (const twice of ["Shop-API", "acme/shop-api"]) {
      const selection = ["shop-web", "shop-api", twice];
      expect(sectionMismatch(checkout, selection, repos)).toEqual({ reason: "Checkout takes exactly shop-web and shop-api", fix: `remove ${twice}` });
      expect(matchingSection([checkout], selection, repos)).toBeNull();
      expect(withExactRepos(ownRepos(...selection), checkout, repos)).toEqual({ ...ownRepos("shop-web", "shop-api"), required: ["shop-web", "shop-api"] });
    }
  });

  test("are none when they fit, nor for a manual section", () => {
    expect(sectionMismatch(checkout, ["shop-api", "shop-web"], repos)).toBeNull();
    expect(sectionMismatch(manual, ["analytics"], repos)).toBeNull();
    expect(sectionMismatch(manual, [], repos)).toBeNull();
  });
});

describe("choosing a section", () => {
  const mine = ownRepos("shop-web");

  test("adds its repos to the user's own and says which came from it", () => {
    const choice = withSection(mine, checkout, repos);
    expect(choice.selection).toEqual(["shop-web", "shop-api"]);
    expect(sectionReposNote(choice, checkout)).toBe("shop-api comes from Checkout");
    expect(sectionReposNote(mine, checkout)).toBeNull();
    expect(sectionReposNote(withSection(mine, analytics, repos), analytics)).toBe("analytics comes from its section");
  });

  test("takes back only what the previous one had added", () => {
    const other = section("Data", ["analytics", "shop-api"]);
    const chosen = withSection(withSection(mine, checkout, repos), other, repos);
    expect(chosen.selection).toEqual(["shop-web", "analytics", "shop-api"]);
    expect(sectionReposNote(chosen, other)).toBe("analytics and shop-api come from Data");
    expect(withSection(chosen, manual, repos)).toEqual(mine);
    expect(withSection(chosen, null, repos)).toEqual(mine);
  });

  test("leaves a repo the user picked again by hand, and one a ticket names", () => {
    const again = toggle(toggle(withSection(mine, checkout, repos), "shop-api"), "shop-api");
    expect(withSection(again, null, repos).selection).toEqual(["shop-web", "shop-api"]);
    // Whichever comes first, the ticket or the section.
    const before = withSection(link(mine, "ABC-1", ["shop-api"]), checkout, repos);
    const after = link(withSection(mine, checkout, repos), "ABC-1", ["shop-api"]);
    for (const choice of [before, after]) {
      expect([ticketOf(choice, "shop-api"), sectionReposNote(choice, checkout)]).toEqual(["ABC-1", null]);
      expect(withSection(choice, null, repos).selection).toEqual(["shop-web", "shop-api"]);
    }
  });

  test("leaves out a repo removed by hand, and says so, until its one click adds it", () => {
    const removed = toggle(ownRepos("shop-web", "shop-api"), "shop-api");
    const chosen = withSection(removed, checkout, repos);
    expect(chosen.selection).toEqual(["shop-web"]);
    expect(sectionMismatch(checkout, chosen.selection, repos)?.fix).toBe("add shop-api");
    const fitted = withExactRepos(chosen, checkout, repos);
    expect(fitted.selection).toEqual(["shop-web", "shop-api"]);
    // Accepted, it is out no longer: it comes with what names it, and goes with it.
    const left = withSection(fitted, null, repos);
    expect(left.selection).toEqual(["shop-web"]);
    expect(link(left, "ABC-1", ["shop-api"]).selection).toEqual(["shop-web", "shop-api"]);
  });

  test("brings a repo that has the name of what every object has", () => {
    const core = section("Core", ["constructor"]);
    const chosen = withSection(mine, core, repos);
    expect([chosen.selection, sectionReposNote(chosen, core)]).toEqual([["shop-web", "constructor"], "constructor comes from Core"]);
    expect(sectionReposNote(ownRepos("toString"), core)).toBeNull();
    expect(withSection(chosen, null, repos).selection).toEqual(["shop-web"]);
  });

  test("never adds twice a repo named with and without the main organization", () => {
    const qualified = section("Checkout", ["acme/shop-web", "Acme/Shop-API"]);
    // Named as the repo picker knows it.
    expect(withSection(mine, qualified, repos).selection).toEqual(["shop-web", "shop-api"]);
    expect(withSection(ownRepos("acme/shop-web"), checkout, repos).selection).toEqual(["acme/shop-web", "shop-api"]);
  });

  test("the selection made to fit holds its repos and nothing else", () => {
    const off = link(ownRepos("analytics", "shop-web"), "ABC-1", ["other/storybook"]);
    const fitted = withExactRepos(off, checkout, repos);
    expect(fitted.selection).toEqual(["shop-web", "shop-api"]);
    expect(sectionReposNote(fitted, checkout)).toBe("shop-api comes from Checkout");
    expect(sectionMismatch(checkout, fitted.selection, repos)).toBeNull();
    // Leaving the section then keeps what was the user's.
    expect(withSection(fitted, null, repos)).toEqual(mine);
  });
});

describe("the default repos nobody touched", () => {
  const shown = (choice: ReturnType<typeof withSection>, of: SectionInfo) => ({
    repos: choice.selection,
    warning: sectionMismatch(of, choice.selection, repos)?.fix ?? null,
    note: sectionReposNote(choice, of),
  });

  test("give way to the repos of the section chosen, which are the only ones it takes", () => {
    const chosen = withSection(defaultRepos("shop-web", "shop-api"), analytics, repos);
    expect(shown(chosen, analytics)).toEqual({ repos: ["analytics"], warning: null, note: "analytics comes from its section" });
    const other = withSection(defaultRepos("analytics"), checkout, repos);
    expect(shown(other, checkout)).toEqual({ repos: ["shop-web", "shop-api"], warning: null, note: "shop-web and shop-api come from Checkout" });
  });

  test("give way one by one: those the section takes stay", () => {
    const chosen = withSection(defaultRepos("analytics", "shop-web"), section("Checkout", ["acme/Shop-Web", "shop-api"]), repos);
    expect(shown(chosen, checkout)).toEqual({ repos: ["shop-web", "shop-api"], warning: null, note: "shop-api comes from Checkout" });
  });

  test("stay as they are in a manual section", () => {
    expect(withSection(defaultRepos("shop-web", "shop-api"), manual, repos)).toEqual(defaultRepos("shop-web", "shop-api"));
  });

  test("come back in their place once the section is left, or for one that takes them", () => {
    const before = toggle(defaultRepos("shop-web", "shop-api"), "other/storybook");
    expect(before.selection).toEqual(["shop-web", "shop-api", "other/storybook"]);
    const chosen = withSection(before, analytics, repos);
    expect(chosen.selection).toEqual(["other/storybook", "analytics"]);
    // None, automatic or a new section; then a manual one.
    expect(withSection(chosen, null, repos)).toEqual(before);
    expect(withSection(chosen, manual, repos)).toEqual(before);
    const back = withSection(withSection(defaultRepos("shop-web", "shop-api"), analytics, repos), checkout, repos);
    expect(shown(back, checkout)).toEqual({ repos: ["shop-web", "shop-api"], warning: null, note: null });
  });

  test("do not come back once the user changed the repos by hand meanwhile", () => {
    const chosen = withSection(defaultRepos("shop-web"), analytics, repos);
    expect(withSection(toggle(chosen, "other/storybook"), null, repos).selection).toEqual(["other/storybook"]);
    expect(withSection(toggle(chosen, "analytics"), null, repos).selection).toEqual([]);
    // Nor do they leave again: what is in the choice by then is the user's.
    const again = toggle(withSection(chosen, null, repos), "other/storybook");
    expect(withSection(again, analytics, repos).selection).toEqual(["other/storybook", "analytics"]);
  });

  test("are no longer untouched once removed and picked again; what the user chose is what the warning names", () => {
    const again = toggle(toggle(defaultRepos("shop-web", "shop-api"), "shop-web"), "shop-web");
    expect(shown(withSection(again, analytics, repos), analytics)).toMatchObject({ repos: ["shop-web", "analytics"], warning: "remove shop-web" });
    const added = toggle(defaultRepos("shop-web"), "other/storybook");
    expect(shown(withSection(added, analytics, repos), analytics)).toMatchObject({ repos: ["other/storybook", "analytics"], warning: "remove other/storybook" });
    // Chosen before the dialog opened: a parent's, a link's.
    expect(shown(withSection(ownRepos("shop-web"), analytics, repos), analytics).warning).toBe("remove shop-web");
  });

  test("come back too after the one click that made the user's own repos fit", () => {
    const off = withSection(toggle(defaultRepos("shop-web"), "other/storybook"), analytics, repos);
    const fitted = withExactRepos(off, analytics, repos);
    expect(fitted.selection).toEqual(["analytics"]);
    expect(withSection(fitted, null, repos)).toEqual(defaultRepos("shop-web"));
  });

  test("stay while a linked ticket names them, before or after the section is chosen, and only then", () => {
    const before = withSection(link(defaultRepos("shop-web"), "ABC-1", ["shop-web"]), analytics, repos);
    const after = link(withSection(defaultRepos("shop-web"), analytics, repos), "ABC-1", ["shop-web"]);
    for (const choice of [before, after]) {
      expect([...choice.selection].sort()).toEqual(["analytics", "shop-web"]);
      expect(sectionMismatch(analytics, choice.selection, repos)?.fix).toBe("remove shop-web");
      // The chip says why it is there.
      expect(ticketOf(choice, "shop-web")).toBe("ABC-1");
      expect(withoutReposFrom(choice, "ABC-1").selection).toEqual(["analytics"]);
      const left = withSection(choice, null, repos);
      expect(left.selection).toEqual(["shop-web"]);
      expect(ticketOf(left, "shop-web")).toBeUndefined();
      expect(withoutReposFrom(left, "ABC-1")).toEqual(defaultRepos("shop-web"));
    }
  });
});

test("a default repo the section takes is never said to come from it, even once named by a ticket", () => {
  const linked = withSection(link(defaultRepos("shop-web"), "ABC-1", ["shop-web"]), checkout, repos);
  expect(sectionReposNote(linked, checkout)).toBe("shop-api comes from Checkout");
  expect(sectionReposNote(withoutReposFrom(linked, "ABC-1"), checkout)).toBe("shop-api comes from Checkout");
});

test("a repo of the section that a ticket names too stays the section's when the ticket is unlinked", () => {
  const before = link(withSection(defaultRepos("shop-web"), checkout, repos), "ABC-1", ["shop-api"]);
  const after = withSection(link(defaultRepos("shop-web"), "ABC-1", ["shop-api"]), checkout, repos);
  for (const choice of [before, after]) {
    expect(ticketOf(choice, "shop-api")).toBe("ABC-1");
    const unlinked = withoutReposFrom(choice, "ABC-1");
    expect(unlinked.selection).toEqual(["shop-web", "shop-api"]);
    expect(sectionReposNote(unlinked, checkout)).toBe("shop-api comes from Checkout");
    expect(withSection(unlinked, null, repos)).toEqual(defaultRepos("shop-web"));
  }
});

test("a repo that two linked tickets and the section name goes to the other ticket, then to the section, whatever came first", () => {
  const ticket = (id: string) => (choice: RepoChoice) => link(choice, id, ["shop-api"]);
  const choose = (choice: RepoChoice) => withSection(choice, checkout, repos);
  for (const steps of [[choose, ticket("ABC-1"), ticket("ABC-2")], [ticket("ABC-1"), choose, ticket("ABC-2")], [ticket("ABC-1"), ticket("ABC-2"), choose]]) {
    const all = steps.reduce((choice, step) => step(choice), ownRepos("shop-web"));
    const one = withoutReposFrom(all, "ABC-1");
    expect([one.selection, ticketOf(one, "shop-api"), sectionReposNote(one, checkout)]).toEqual([["shop-web", "shop-api"], "ABC-2", null]);
    const none = withoutReposFrom(one, "ABC-2");
    expect([none.selection, ticketOf(none, "shop-api"), sectionReposNote(none, checkout)]).toEqual([["shop-web", "shop-api"], undefined, "shop-api comes from Checkout"]);
    expect(withSection(none, null, repos)).toEqual(ownRepos("shop-web"));
  }
});

test("a default repo that gave way stays while one of the tickets that name it is linked", () => {
  const linked = ["ABC-1", "ABC-2"].reduce((choice, ticket) => link(choice, ticket, ["shop-web"]), withSection(defaultRepos("shop-web"), analytics, repos));
  const one = withoutReposFrom(linked, "ABC-1");
  expect([...one.selection].sort()).toEqual(["analytics", "shop-web"]);
  expect(withoutReposFrom(one, "ABC-2").selection).toEqual(["analytics"]);
});

test("a ticket's own spelling of a default repo is that repo: it stays while the ticket names it, whatever the section takes", () => {
  const linked = link(withSection(defaultRepos("shop-web"), analytics, repos), "ABC-1", ["acme/Shop-Web"]);
  expect([...linked.selection].sort()).toEqual(["analytics", "shop-web"]);
  expect(withoutReposFrom(linked, "ABC-1").selection).toEqual(["analytics"]);
  expect(withSection(linked, null, repos).selection).toEqual(["shop-web"]);
});

describe("a new section's name", () => {
  const sections = [checkout, section("Daily reviews", undefined, { reviews: true })];

  test("is refused when another section or a heading of the sidebar has it, as the daemon does", () => {
    expect(sectionNameProblem("checkOUT ", sections)).toBe("A section is already named Checkout: pick another name.");
    expect(sectionNameProblem("daily  Reviews", sections)).toBe("A section is already named Daily reviews: pick another name.");
    for (const heading of ["Pinned", " workspaces", "ARCHIVED"]) expect(sectionNameProblem(heading, sections)).toContain("is already a heading of the sidebar");
  });

  test("is fine otherwise, its spaces collapsed; nothing typed yet is no mistake", () => {
    expect(sectionNameProblem("Payments", sections)).toBeNull();
    expect(sectionNameProblem("   ", sections)).toBeNull();
    expect(sectionName("  Back   end ")).toBe("Back end");
  });
});

describe("what the row says of the section", () => {
  const sections = [checkout, manual];

  test("nothing chosen: where the daemon files the workspace on its own", () => {
    expect(sectionNote(null, sections, null)).toBe("otherwise it goes to Workspaces");
    expect(sectionNote(null, sections, checkout)).toBe("otherwise it goes to Checkout, which matches these repos");
    expect(sectionNote(null, sections, section("shop-web", ["shop-web"]))).toBe("otherwise it goes to shop-web, which matches this repo");
  });

  test("none chosen, though one matches", () => {
    expect(sectionNote({ kind: "none" }, sections, null)).toBe("otherwise it goes to Workspaces");
    expect(sectionNote({ kind: "none" }, sections, checkout)).toBe("it goes to Workspaces, though Checkout matches these repos");
  });

  test("a section deleted from another window since it was chosen", () => {
    const gone = { kind: "section" as const, id: "id-Gone", name: "Gone" };
    expect(sectionNote(gone, sections, null)).toBe("Gone was deleted: choose another, or it goes to Workspaces");
    expect(sectionNote(gone, sections, checkout)).toBe("Gone was deleted: choose another, or it goes to Checkout, which matches these repos");
  });

  test("a new one is made with the workspace; one of the sidebar needs no word", () => {
    expect(sectionNote({ kind: "new", name: "Payments" }, sections, checkout)).toBe("new, created with the workspace");
    expect(sectionNote({ kind: "section", id: checkout.id, name: "Old name" }, sections, null)).toBeNull();
  });
});
