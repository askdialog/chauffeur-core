import { expect, test } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { filterOptions, NO_CHOICES, searchExcerpt, searchFilters, searchHint, workspaceKept } from "./search";

test("an excerpt highlights several matched words while keeping markup as text", () => {
  expect(searchExcerpt('…la \u0001connexion\u0002 <script> à \u0001Shopify\u0002…')).toEqual([
    { text: "…la ", highlight: false },
    { text: "connexion", highlight: true },
    { text: " <script> à ", highlight: false },
    { text: "Shopify", highlight: true },
    { text: "…", highlight: false },
  ]);
  expect(searchExcerpt("")).toEqual([]);
});

test("an excerpt reads as text: no link address, bold mark, heading or table bar, its highlights kept", () => {
  const text = (snippet: string) => searchExcerpt(snippet).map((part) => part.text).join("");
  expect(text("## Fix\n\n**Twice** the [webhook](https://example.com/a) with `retry`")).toBe("Fix Twice the webhook with retry");
  expect(text("| | Mode | [Docs](https://example.com) say so |\n|---|:-:|---|\n| Next | row")).toBe("Mode · Docs say so Next · row");
  expect(text("see [the guide](https://example.com/very-lo…")).toBe("see the guide…");
  // A pipe inside a line is a command's, not a table's.
  expect(text("run cat a.log | grep webhook")).toBe("run cat a.log | grep webhook");
  expect(searchExcerpt("[doc](https://\u0001example\u0002.com) then")).toEqual([
    { text: "doc", highlight: false },
    { text: " then", highlight: false },
  ]);
});

const now = new Date("2026-11-08T12:00:00.000Z");

test("choices left at any narrow nothing, and a date range counts back from now", () => {
  expect(searchFilters(NO_CHOICES, now)).toEqual({ sources: [], repos: [], tickets: [] });
  expect(searchFilters({ scope: "archived", where: "notes", repo: "api", ticket: "XYZ-1", date: "week", pr: "with" }, now)).toEqual({
    state: "archived",
    sources: ["notes"],
    repos: ["api"],
    tickets: ["XYZ-1"],
    since: "2026-11-01T12:00:00.000Z",
    pr: "any",
  });
  expect(searchFilters({ ...NO_CHOICES, pr: "merged" }, now).pr).toBe("merged");
});

function workspace(state: WorkspaceInfo["state"], repos: string[], tickets: string[]): WorkspaceInfo {
  return {
    state,
    worktrees: repos.map((repo) => ({ repo, origin: "workspace" })),
    tickets: tickets.map((identifier) => ({ identifier, title: null, url: null })),
  } as unknown as WorkspaceInfo;
}

test("a workspace matched by name stays listed only under the filters its own info answers", () => {
  const archived = workspace("archived", ["api"], ["XYZ-1"]);
  expect(workspaceKept(archived, NO_CHOICES)).toBe(true);
  expect(workspaceKept(archived, { ...NO_CHOICES, scope: "archived", repo: "api", ticket: "xyz-1", where: "titles" })).toBe(true);
  expect(workspaceKept(archived, { ...NO_CHOICES, scope: "active" })).toBe(false);
  expect(workspaceKept(archived, { ...NO_CHOICES, repo: "web" })).toBe(false);
  expect(workspaceKept(archived, { ...NO_CHOICES, where: "messages" })).toBe(false);
  // The daemon knows its dates and pull requests: its own results list it then.
  expect(workspaceKept(archived, { ...NO_CHOICES, pr: "merged" })).toBe(false);
  expect(workspaceKept(archived, { ...NO_CHOICES, date: "month" })).toBe(false);
});

test("the filters offer the workspaces' repos and tickets once each, sorted", () => {
  expect(filterOptions([workspace("ready", ["web", "api"], ["XYZ-10", "XYZ-9"]), workspace("archived", ["api"], ["XYZ-9"])])).toEqual({
    repos: ["api", "web"],
    tickets: ["XYZ-9", "XYZ-10"],
  });
});

test("the bottom of ⌘K says what to type, then what is still to come, and claims no more than it finds", () => {
  expect(searchHint(false, "ready")).toStartWith("Describe it in your own words: messages, notes, pull requests");
  expect(searchHint(false, "disabled")).toStartWith("Type words you remember: messages, notes, pull requests");
  expect(searchHint(true, "starting")).toBe("Results by meaning in a moment…");
  expect(searchHint(true, "ready")).toBeNull();
});
