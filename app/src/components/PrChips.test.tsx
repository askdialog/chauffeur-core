import { expect } from "bun:test";
import type { PrInfo } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";

const pr = (repo: string, more: Partial<PrInfo> = {}): PrInfo => ({
  repo, group: null, branch: "jc/filter", base_branch: "main", ahead: 1, dirty: false, number: null, pr_base_branch: null, url: null, state: null, title: null,
  is_draft: false, checks: null, review_decision: null, mergeable: null, merge_methods: [], can_merge: null, merge_blocker: null, ...more,
});

domTest("a repo whose pull request could not be read does not say it has none, nor offers to merge what it last knew", import.meta.path, async ({ render }) => {
  const { PrRow } = await import("./PrChips");
  // Room for every chip: without any, only the off-screen copies that measure them would be there.
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, value: 1000 });
  const cut = { error: "no network", since: "2026-12-27T10:09:00Z" };
  const known = pr("api", { number: 7n, url: "https://example.com/7", state: "OPEN", title: "Prices", mergeable: "MERGEABLE", merge_blocker: "GitHub no longer answers", read_failure: { ...cut, read_at: "2026-12-27T10:08:00Z" } });
  const prs = [pr("web", { read_failure: cut }), known, pr("emails")];
  await render(<PrRow repos={["web", "api", "emails"]} status={{ prs, error: null, loading: false, refresh: () => {} }} refreshable onMerge={() => {}} />);
  const chip = (repo: string) => [...document.querySelectorAll<HTMLElement>(`[data-repo-chip="${repo}"]`)].find((one) => !one.closest("[aria-hidden]"))!;
  expect(chip("web").textContent).toBe("web↑1PR not read");
  expect(chip("web").title).toContain("Could not be read: no network");
  expect(chip("api").textContent).toContain("#7");
  expect(document.querySelector('[data-testid="merge"]')).toBeNull();
  // Said once: the blocker is for the clients that do not know of the failure.
  expect(chip("api").title.split("\n").slice(2)).toEqual([expect.stringMatching(/^As of .*, not read since: no network$/)]);
  expect(chip("emails").textContent).toBe("emails↑1no PR");
  expect(chip("emails").title).not.toContain("read");
});
