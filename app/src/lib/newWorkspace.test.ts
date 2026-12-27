import { describe, expect, test } from "bun:test";
import type { RepoInfo } from "@chauffeur/protocol";
import { defaultRepos, ownRepos, repo } from "@/test/repos";
import {
  branchErrorOf,
  branchPrefix,
  branchPreview,
  checkoutBranch,
  isDesignShareLink,
  isClaudeArtifactLink,
  isWorkspaceShareLink,
  type RepoChoice,
  slugify,
  startsTicket,
  ticketOf,
  toggledRepo,
  withoutReposFrom,
  withReposFrom,
} from "./newWorkspace";
import { RpcCallError } from "./rpc";

const base = { kind: "workspace" as const, prefix: "jc", branch: "", name: "", child: false, tickets: [], linked: {}, shareTitle: null };
const cart = { identifier: "ABC-123", title: "Checkout loses or randomly resets the cart" };

describe("slugify", () => {
  test("keeps letters and digits, lower-cased, other runs as one dash, as the daemon does", () => {
    expect(slugify("Fix the Price  filter!", 60)).toBe("fix-the-price-filter");
    expect(slugify("équipe café", 60)).toBe("equipe-cafe");
    expect(slugify("  --a--  ", 60)).toBe("a");
  });

  test("a cut never ends on a dash", () => {
    expect(slugify("retry bedrock read", 6)).toBe("retry");
  });
});

describe("branchPreview", () => {
  test("an exploration and a design have no branch", () => {
    expect(branchPreview({ ...base, kind: "explore" })).toEqual({ kind: "none" });
    expect(branchPreview({ ...base, kind: "design" })).toEqual({ kind: "none" });
  });

  test("without name nor ticket, the prefix is known and the rest comes from the first prompt", () => {
    expect(branchPreview(base)).toEqual({ kind: "later", prefix: "jc/", note: "named from the first prompt" });
  });

  test("a typed branch wins over everything", () => {
    expect(branchPreview({ ...base, branch: " jc/mine ", tickets: [cart] })).toEqual({ kind: "known", branch: "jc/mine", from: null });
  });

  test("one ticket with Linear's branch takes it", () => {
    const linked = { "ABC-123": { identifier: "ABC-123", branch_name: "jc/abc-123-checkout-loses-the-cart", state: "In Progress", state_type: "started", repos: [] } };
    expect(branchPreview({ ...base, tickets: [cart], linked })).toEqual({
      kind: "known",
      branch: "jc/abc-123-checkout-loses-the-cart",
      from: "from ABC-123 in Linear",
    });
  });

  test("one ticket without Linear's branch takes its id and title after the prefix", () => {
    expect(branchPreview({ ...base, tickets: [cart] })).toMatchObject({
      branch: "jc/abc-123-checkout-loses-or-randomly-resets-the-ca",
    });
  });

  test("a child's branch is the ticket id and title", () => {
    expect(branchPreview({ ...base, child: true, tickets: [cart] })).toMatchObject({
      branch: "ABC-123/checkout-loses-or-randomly-resets-the-cart",
    });
  });

  test("a typed name names the branch; two tickets do not", () => {
    expect(branchPreview({ ...base, name: "Retry Bedrock read" })).toMatchObject({ branch: "jc/retry-bedrock-read" });
    expect(branchPreview({ ...base, tickets: [cart, { identifier: "XYZ-1", title: "x" }] }).kind).toBe("later");
  });

  test("an imported share is named after its title, as a fork", () => {
    expect(branchPreview({ ...base, shareTitle: "Checkout redesign" })).toMatchObject({ branch: "jc/checkout-redesign-fork" });
  });
});

test("the prefix is the setting, else the GitHub login, else chauffeur", () => {
  expect(branchPrefix({ branch_prefix: "jc", github_login: "justin" })).toBe("jc");
  expect(branchPrefix({ branch_prefix: "", github_login: "justin" })).toBe("justin");
  expect(branchPrefix(null)).toBe("chauffeur");
});

// The main organization is acme: its repos are named without it.
const catalog = [repo("web"), repo("api"), repo("analytics"), { ...repo("web"), key: "other/web", owner: "other", full_name: "other/web" }];
const link = (choice: RepoChoice, ticket: string, repos: string[]) => withReposFrom(choice, ticket, repos, catalog);
const toggle = (choice: RepoChoice, name: string) => toggledRepo(choice, name, catalog);

describe("the repos a ticket brings", () => {
  test("are marked as its own, and go when it is unlinked", () => {
    const choice = link(ownRepos("web"), "ABC-123", ["api", "web", "analytics"]);
    expect(choice.selection).toEqual(["web", "api", "analytics"]);
    expect(choice.selection.map((repo) => ticketOf(choice, repo))).toEqual([undefined, "ABC-123", "ABC-123"]);
    expect(withoutReposFrom(choice, "ABC-123")).toEqual(ownRepos("web"));
  });

  test("a default repo a ticket names too was not brought by it: unmarked, it stays when the ticket is unlinked", () => {
    const choice = link(defaultRepos("web"), "ABC-123", ["web", "api"]);
    expect(choice.selection.map((repo) => ticketOf(choice, repo))).toEqual([undefined, "ABC-123"]);
    expect(withoutReposFrom(choice, "ABC-123")).toEqual(defaultRepos("web"));
  });

  test("a repo removed and picked again by hand is the user's own", () => {
    let choice = link(ownRepos(), "ABC-123", ["analytics"]);
    choice = toggle(toggle(choice, "analytics"), "analytics");
    expect(choice).toEqual(ownRepos("analytics"));
    expect(withoutReposFrom(choice, "ABC-123").selection).toEqual(["analytics"]);
  });

  test("a repo two linked tickets name stays until both are unlinked, its chip naming one still linked", () => {
    const linked = link(link(ownRepos("web"), "ABC-1", ["api"]), "ABC-2", ["api", "analytics"]);
    expect(ticketOf(linked, "api")).toBe("ABC-1");
    expect(withoutReposFrom(linked, "ABC-2").selection).toEqual(["web", "api"]);
    const second = withoutReposFrom(linked, "ABC-1");
    expect(second.selection).toEqual(["web", "api", "analytics"]);
    expect(ticketOf(second, "api")).toBe("ABC-2");
    expect(withoutReposFrom(second, "ABC-2")).toEqual(ownRepos("web"));
  });

  test("a repo removed by hand stays out, whatever ticket names it then or later, until it is picked again", () => {
    const removed = toggle(link(link(ownRepos("web"), "ABC-1", ["api"]), "ABC-2", ["api"]), "api");
    for (const ticket of ["ABC-1", "ABC-2"]) expect(withoutReposFrom(removed, ticket).selection).toEqual(["web"]);
    expect(link(removed, "ABC-3", ["acme/API", "analytics"]).selection).toEqual(["web", "analytics"]);
    // Picked again, it is the user's own as if it had never been out.
    expect(toggle(removed, "api")).toEqual(ownRepos("web", "api"));
  });

  test("a repo may have the name of what every object has", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(ticketOf(ownRepos(name), name)).toBeUndefined();
      const linked = link(ownRepos("web"), "ABC-1", [name]);
      expect([linked.selection, ticketOf(linked, name)]).toEqual([["web", name], "ABC-1"]);
      expect(withoutReposFrom(linked, "ABC-1").selection).toEqual(["web"]);
    }
  });
});

describe("one repo named in two ways", () => {
  test("is chosen once when a ticket names it: in any case, with the main organization or without", () => {
    expect(link(ownRepos("api"), "ABC-1", ["API", "acme/api", "Acme/API"])).toEqual(ownRepos("api"));
    const brought = link(ownRepos(), "ABC-1", ["acme/API", "api"]);
    // As the repo picker names it.
    expect(brought.selection).toEqual(["api"]);
    expect(withoutReposFrom(brought, "ABC-1")).toEqual(ownRepos());
    // As given, while the catalog does not have it.
    expect(link(ownRepos(), "ABC-1", ["New-Repo", "acme/new-repo"]).selection).toEqual(["New-Repo"]);
  });

  test("is two repos when another owner has one of that name", () => {
    expect(link(ownRepos("web"), "ABC-1", ["Other/Web", "other/web"]).selection).toEqual(["web", "other/web"]);
  });

  test("is one row to pick in the repo picker, which takes the place of the other spelling", () => {
    const linked = withReposFrom(ownRepos("web"), "ABC-1", ["acme/api"], []);
    expect(linked.selection).toEqual(["web", "acme/api"]);
    const picked = toggle(linked, "api");
    expect(picked).toEqual(ownRepos("web", "api"));
    expect(toggle(picked, "api").selection).toEqual(["web"]);
    // Both given to the dialog: the chip removed is the one clicked.
    expect(toggle(ownRepos("api", "API"), "API").selection).toEqual(["api"]);
  });
});

test("a ticket moves to In Progress only from a workspace, with the setting on, when not started", () => {
  const ticket = (state_type: string | null) => ({ identifier: "XYZ-1", branch_name: null, state: null, state_type, repos: [] });
  expect(startsTicket(ticket("unstarted"), true, "workspace")).toBe(true);
  expect(startsTicket(ticket("backlog"), true, "workspace")).toBe(true);
  expect(startsTicket(ticket("started"), true, "workspace")).toBe(false);
  expect(startsTicket(ticket("unstarted"), false, "workspace")).toBe(false);
  expect(startsTicket(ticket("unstarted"), true, "explore")).toBe(false);
  expect(startsTicket(undefined, true, "workspace")).toBe(false);
});

test("an exploration names the base branch its repos share", () => {
  const repo = (key: string, default_branch: string | null) => ({ key, default_branch }) as RepoInfo;
  const repos = [repo("a", "main"), repo("b", "main"), repo("c", "staging")];
  expect(checkoutBranch(repos, ["a", "b"])).toBe("origin/main");
  expect(checkoutBranch(repos, ["a", "c"])).toBeNull();
  expect(checkoutBranch(repos, [])).toBeNull();
});

test("a refusal naming the branch gives its suggestion; others are not the branch's", () => {
  const held = new RpcCallError("workspace.create", { code: 409, message: "held", data: { field: "branch", suggestion: "jc/x-2" } });
  expect(branchErrorOf(held)).toEqual({ suggestion: "jc/x-2" });
  const invalid = new RpcCallError("workspace.create", { code: 400, message: "bad", data: { field: "branch" } });
  expect(branchErrorOf(invalid)).toEqual({ suggestion: null });
  expect(branchErrorOf(new RpcCallError("workspace.create", { code: 400, message: "no repo" }))).toBeNull();
  expect(branchErrorOf(new Error("x"))).toBeNull();
});

test("share links are told apart: a workspace's /w/, a design's /s/", () => {
  expect(isWorkspaceShareLink("https://share.example.com/w/7a2f9c01")).toBe(true);
  expect(isWorkspaceShareLink("https://share.example.com/s/7a2f9c01")).toBe(false);
  expect(isDesignShareLink("https://share.example.com/s/7a2f9c01")).toBe(true);
  expect(isDesignShareLink("https://share.example.com/s/7a2f9c01?x=1")).toBe(true);
  expect(isDesignShareLink("not a link")).toBe(false);
});

test("Claude imports accept public artifact links and reject other hosts and credentials", () => {
  expect(isClaudeArtifactLink("https://claude.ai/artifact/AbCdEf1234567890#page-example")).toBe(true);
  for (const link of ["https://example.com/artifact/a", "http://claude.ai/artifact/a", "https://user@claude.ai/artifact/a", "https://claude.ai:123/artifact/a", "https://claude.ai/chat/a"]) {
    expect(isClaudeArtifactLink(link)).toBe(false);
  }
});
