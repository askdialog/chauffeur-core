import { describe, expect, test } from "bun:test";
import type { AgentUsage, ClaudeCodeImportResult, CodeFolder, RepoInfo } from "@chauffeur/protocol";
import { agentState, agentToUse, checkedAtFirst, codeRows, codeSearch, dayInWords, example, lastWorkedFirst, pickUp, shortPath } from "./firstRun";

const usage = (agent: AgentUsage["agent"], more: Partial<AgentUsage> = {}): AgentUsage => ({
  agent, plan: null, windows: [], error: null, read_at: null, failed_at: null, extra_usage: null, account: "signed_out", account_error: "not logged in", ...more,
});

describe("the agents' rows", () => {
  test("each says what stands between the user and that agent", () => {
    expect(agentState(undefined, false)).toEqual({ kind: "checking" });
    expect(agentState(usage("claude", { account: "signed_in", plan: "max" }), false)).toEqual({ kind: "ready", plan: "Max" });
    expect(agentState(usage("codex"), false)).toEqual({ kind: "signed_out" });
    expect(agentState(usage("codex"), true)).toEqual({ kind: "signing_in" });
    expect(agentState(usage("claude", { expired: true, account_error: "401" }), false)).toEqual({ kind: "expired", detail: "401" });
    expect(agentState(usage("vibe", { account: "unknown", not_installed: "no vibe" }), false)).toEqual({ kind: "not_installed", detail: "no vibe" });
    expect(agentState(usage("claude", { account: "unknown", error: "no answer after 30 s" }), false)).toEqual({ kind: "unread", detail: "no answer after 30 s" });
  });

  test("the steps go on with the agent picked, else with the first that can work", () => {
    const both = [usage("claude", { account: "signed_in" }), usage("codex", { account: "signed_in" }), usage("vibe")];
    expect(agentToUse(both, null)).toBe("claude");
    expect(agentToUse(both, "codex")).toBe("codex");
    expect(agentToUse([usage("claude"), both[1]!], "claude")).toBe("codex");
    expect(agentToUse([usage("claude"), usage("codex")], "codex")).toBeNull();
    expect(agentToUse(null, null)).toBeNull();
  });
});

const NOW = Date.parse("2026-12-28T10:00:00");
const WORDS = { forge: "GitHub", computer: "this Mac" };
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

const repo = (full_name: string, more: Partial<RepoInfo> = {}): RepoInfo => {
  const [owner = "", name = ""] = full_name.split("/");
  return {
    name, key: name, full_name, owner, owner_is_org: true, private: true, local: false, clone_path: null, default_branch: "main",
    description: null, pushed_at: daysAgo(40), is_default: false, last_used: null, ...more,
  };
};
const folder = (path: string, days: number, repo: string | null = null): CodeFolder => ({ path, name: repo?.split("/")[1] ?? path.split("/").at(-1)!, repo, worked_at: daysAgo(days) });

describe("the code to choose from", () => {
  const repos = [repo("acme/help-center", { pushed_at: daysAgo(9) }), repo("acme/shop-web"), repo("tester/notes")];
  const folders = [folder("/Users/me/code/shop-web", 1, "Acme/Shop-Web"), folder("/Users/me/code/old-tool", 200, "friend/old-tool"), folder("/Users/me/code/prototype", 60)];

  test("with the forge connected, a repo cloned here shows once, and what no forge knows shows apart", () => {
    const { forge, here } = codeRows(repos, folders, WORDS, NOW);
    expect(forge.map((row) => [row.name, row.detail])).toEqual([
      ["shop-web", "acme, also on this Mac"],
      ["help-center", "acme"],
      ["notes", "tester"],
      ["old-tool", "friend, also on this Mac"],
    ]);
    // As the forge writes it, whatever the clone's remote says.
    expect(forge[0]!.chosen).toEqual({ repo: "acme/shop-web", path: "/Users/me/code/shop-web" });
    expect(forge[1]!.chosen).toEqual({ repo: "acme/help-center" });
    expect(here.map((row) => [row.name, row.detail])).toEqual([["prototype", "~/code/prototype"]]);
  });

  test("without it, every folder shows, and says when it is not on the forge", () => {
    const { forge, here } = codeRows(null, folders, WORDS, NOW);
    expect(forge).toEqual([]);
    expect(here.map((row) => row.detail)).toEqual(["~/code/shop-web", "~/code/prototype, not on GitHub", "~/code/old-tool"]);
  });

  test("what the user worked in this week comes first, whatever others pushed since", () => {
    const { forge } = codeRows([repo("acme/busy", { pushed_at: daysAgo(0) })], [folder("/c/web", 6, "acme/web"), folder("/c/api", 8, "acme/api")], WORDS, NOW);
    expect(forge.map((row) => row.name)).toEqual(["web", "busy", "api"]);
  });

  test("two repos at most come checked: those worked in this week, never one that others only pushed to", () => {
    const rows = codeRows([repo("acme/busy", { pushed_at: daysAgo(0) })], [folder("/c/a", 3, "acme/a"), folder("/c/b", 1), folder("/c/c", 5), folder("/c/d", 8)], WORDS, NOW);
    expect(checkedAtFirst([...rows.forge, ...rows.here], [], NOW)).toEqual(["/c/b", "acme/a"]);
    expect(checkedAtFirst(rows.here.filter((row) => row.name === "d"), [], NOW)).toEqual([]);
  });

  test("back on this step, what was chosen is still checked", () => {
    const { forge, here } = codeRows(repos, folders, WORDS, NOW);
    const chosen = [repo("acme/help-center", { is_default: true }), repo("prototype", { owner: "", clone_path: "/Users/me/code/prototype", is_default: true })];
    expect(checkedAtFirst([...forge, ...here], chosen, NOW)).toEqual(["acme/help-center", "/users/me/code/prototype"]);
  });

  test("the search takes a name, a link or a folder", () => {
    expect(codeSearch(" Shop ")).toEqual({ name: "shop" });
    expect(codeSearch("https://github.com/acme/shop-web/pull/3")).toEqual({ repo: "acme/shop-web" });
    expect(codeSearch("~/code/site")).toEqual({ folder: "~/code/site" });
    expect(codeSearch("/srv/site")).toEqual({ folder: "/srv/site" });
    expect(codeSearch("https://me:s3cret@git.example.com/acme/web")).toEqual({ address: true });
    expect(codeSearch("git@git.example.com:acme/web")).toEqual({ address: true });
    expect(shortPath("/Users/me/code")).toBe("~/code");
    expect(shortPath("/srv/code")).toBe("/srv/code");
  });

  test("a day reads as people say it", () => {
    const said = (days: number) => dayInWords(daysAgo(days), NOW);
    expect([0, 1, 2, 6, 7, 13, 20, 40, 400].map(said)).toEqual(["today", "yesterday", "Saturday", "Tuesday", "last week", "last week", "this month", "in November", "in 2025"]);
    expect(dayInWords("2026-12-21T10:00:00", Date.parse("2027-01-10T10:00:00"))).toBe("in December");
    // Yesterday evening is yesterday, though it was less than a day ago.
    expect(dayInWords("2026-12-27T23:00:00", NOW)).toBe("yesterday");
    expect(dayInWords(null, NOW)).toBe("");
  });
});

test("the first message is about the repo last worked in", () => {
  const chosen = [repo("acme/api", { clone_path: "/c/api" }), repo("acme/help"), repo("acme/web", { clone_path: "/c/web" })];
  const order = lastWorkedFirst(chosen, [folder("/c/other", 0), folder("/c/web", 1), folder("/c/api", 3)]);
  expect(order.map(({ name }) => name)).toEqual(["web", "api", "help"]);
});

test("the examples name the repo", () => {
  expect(example("ask", "shop-api")).toStartWith("How does shop-api work?");
  expect(example("change", "shop-web")).toContain("in shop-web");
});

test("bringing past work in tells what is left open from what is only to read, and what stays out", () => {
  const session = (id: string, outcome: string, reason: string | null = null) => ({ id, title: `T${id}`, folder: "/c", last_active: "", branches: [], outcome, reason, lands_in: null });
  const plan = {
    sessions: [session("1", "import"), session("2", "import"), session("3", "import"), session("4", "running", "still running"), session("5", "skipped", "/tmp is not a git repo")],
    workspaces: [
      { name: "fix/cart", branch: "fix/cart", repos: ["shop-web", "shop-api"], sessions: ["3", "1"], outcome: "import" },
      { name: "changes of docs", branch: null, repos: ["docs"], sessions: [], outcome: "import" },
    ],
    histories: [{ repo: "shop-web", base: "main", sessions: ["2"], workspace: null }],
    warnings: ["“T5” ran in /tmp, which is not a git repo: skipped.", "docs has two clones."],
  } as unknown as ClaudeCodeImportResult;
  expect(pickUp(plan)).toEqual({
    open: [
      { key: "0", title: "T1", detail: "shop-web and shop-api · fix/cart · 1 more conversation" },
      { key: "1", title: "changes of docs", detail: "docs" },
    ],
    past: [{ repo: "shop-web", titles: ["T2"] }],
    left: [
      { key: "4", title: "T4", reason: "still running" },
      { key: "5", title: "T5", reason: "/tmp is not a git repo" },
    ],
    warnings: ["docs has two clones."],
    conversations: 3,
  });
});
