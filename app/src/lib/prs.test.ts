import { describe, expect, test } from "bun:test";
import type { PrInfo } from "@chauffeur/protocol";
import { clockTime } from "./format";
import { commonMethods, lastingFailure, mergeBlocker, noPrText, readAgainIn, readFailureText, stackedAbove, stackedOn } from "./prs";
import { forgeWords } from "./forge";

const pr = (repo: string, state: string, methods: PrInfo["merge_methods"] = []): PrInfo => ({
  repo,
  group: null,
  branch: `${repo}-branch`,
  base_branch: "main",
  ahead: 1,
  dirty: false,
  number: 1n,
  pr_base_branch: "main",
  url: null,
  state,
  title: null,
  is_draft: false,
  checks: null,
  review_decision: null,
  mergeable: null,
  merge_methods: methods,
  can_merge: null,
  merge_blocker: null,
});

describe("merging", () => {
  test("a PR is stacked on the open PR whose branch it merges into", () => {
    const stacked = (name: string, base: string): PrInfo => ({ ...pr("web", "OPEN"), group: name, branch: name, pr_base_branch: base });
    const prs = [stacked("abc-2", "abc-1"), stacked("abc-1", "main")];
    expect(stackedOn(prs[0], prs)?.branch).toBe("abc-1");
    expect(stackedOn(prs[1], prs)).toBeUndefined();
  });

  test("only the methods every repo allows are offered", () => {
    const prs = [pr("a", "OPEN", ["squash", "merge", "rebase"]), pr("b", "OPEN", ["squash", "merge"])];
    expect(commonMethods(prs)).toEqual(["squash", "merge"]);
    expect(commonMethods([pr("c", "OPEN")])).toEqual(["squash", "merge", "rebase"]);
  });

  test("a PR can be merged once its checks pass, it has no conflict and the user may merge", () => {
    const ready: PrInfo = { ...pr("a", "OPEN"), checks: "SUCCESS", mergeable: "MERGEABLE", can_merge: true };
    const blocker = (p: PrInfo) => mergeBlocker(p, [p]);
    expect(blocker(ready)).toBeNull();
    expect(blocker({ ...ready, checks: null, can_merge: null })).toBeNull();
    expect(blocker({ ...ready, checks: "FAILURE" })).toBe("checks failed");
    expect(blocker({ ...ready, checks: "PENDING" })).toBe("checks are running");
    expect(blocker({ ...ready, mergeable: "CONFLICTING" })).toBe("conflicts with main");
    expect(blocker({ ...ready, mergeable: "UNKNOWN" })).toBe("GitHub is still checking for conflicts");
    expect(blocker({ ...ready, can_merge: false })).toBe("you cannot merge into this repo");
    expect(blocker({ ...ready, is_draft: true })).toBe("is a draft");
    expect(blocker({ ...ready, review_decision: "CHANGES_REQUESTED" })).toBe("changes requested");
    expect(blocker({ ...ready, review_decision: "REVIEW_REQUIRED" })).toBe("review required");
    expect(blocker({ ...ready, review_decision: "APPROVED" })).toBeNull();
    expect(blocker({ ...ready, state: "MERGED" })).toBe("is not open");
  });

  test("a PR stacked on an open one waits for it", () => {
    const ready: PrInfo = { ...pr("a", "OPEN"), checks: "SUCCESS", mergeable: "MERGEABLE", can_merge: true };
    const below: PrInfo = { ...ready, branch: "abc-1", number: 6n };
    const above: PrInfo = { ...ready, branch: "abc-2", pr_base_branch: "abc-1" };
    expect(mergeBlocker(above, [below, above])).toBe("stacked on #6, to merge first");
    expect(mergeBlocker(above, [{ ...below, state: "MERGED" }, above])).toBeNull();
    expect(mergeBlocker(below, [below, above])).toBeNull();
    expect(stackedAbove(below, [below, above])).toEqual([above]);
  });

  test("on GitLab, a merge request is numbered with ! and told what else GitLab reports", () => {
    const gitlab = forgeWords("gitlab");
    const ready: PrInfo = { ...pr("a", "OPEN"), checks: "SUCCESS", mergeable: "MERGEABLE", can_merge: true };
    const below: PrInfo = { ...ready, branch: "abc-1", number: 6n };
    const above: PrInfo = { ...ready, branch: "abc-2", pr_base_branch: "abc-1" };
    expect(mergeBlocker(above, [below, above], gitlab)).toBe("stacked on !6, to merge first");
    expect(mergeBlocker({ ...ready, merge_blocker: "threads to resolve" }, [], gitlab)).toBe("threads to resolve");
    expect(mergeBlocker({ ...ready, mergeable: "UNKNOWN" }, [], gitlab)).toBe("GitLab is still checking for conflicts");
  });

  test("a PR is stacked only on a PR of its own repo", () => {
    // Every repo on the workspace's branch; an agent's PR in alpha targets it.
    const ready: PrInfo = { ...pr("alpha", "OPEN"), checks: "SUCCESS", mergeable: "MERGEABLE", can_merge: true };
    const beta: PrInfo = { ...ready, repo: "beta", branch: "jc/dec" };
    const sub: PrInfo = { ...ready, group: "abc-1", branch: "jc/dec--abc-1", pr_base_branch: "jc/dec" };
    expect(stackedOn(sub, [beta, sub])).toBeUndefined();
    expect(mergeBlocker(sub, [beta, sub])).toBeNull();
    const alpha: PrInfo = { ...ready, branch: "jc/dec" };
    expect(stackedOn(sub, [beta, alpha, sub])).toBe(alpha);
  });
});

describe("a PR the forge could not be asked for", () => {
  const now = Date.parse("2026-12-27T10:10:00Z");
  const none: PrInfo = { ...pr("web", "OPEN"), number: null, url: null, state: null };
  const cut = (since: string, read_at?: string): PrInfo => ({ ...none, read_failure: { error: "no network", since, read_at } });

  test("is told apart from none, unless there was none a moment ago", () => {
    const words = forgeWords("github");
    expect(noPrText(none, words)).toBe("no PR");
    expect(noPrText(cut("2026-12-27T10:09:00Z"), words)).toBe("PR not read");
    expect(noPrText(cut("2026-12-27T10:09:00Z", "2026-12-27T10:08:00Z"), words)).toBe("no PR");
  });

  test("says why, and as of when what is told of it is", () => {
    expect(readFailureText(none)).toBeNull();
    expect(readFailureText(cut("2026-12-27T10:09:00Z"))).toBe("Could not be read: no network");
    expect(readFailureText(cut("2026-12-27T10:09:00Z", "2026-12-27T10:08:00Z"))).toBe(`As of ${clockTime("2026-12-27T10:08:00Z")}, not read since: no network`);
  });

  test("goes unsaid while the forge may just be cut for a moment", () => {
    expect(lastingFailure([none, cut("2026-12-27T10:09:00Z")], now)).toBeUndefined();
    expect(lastingFailure([none, cut("2026-12-27T10:07:00Z")], now)?.error).toBe("no network");
    expect(lastingFailure([none], now)).toBeUndefined();
  });

  test("is asked for again soon while the forge may just be cut for a moment", () => {
    expect(readAgainIn([none, cut("2026-12-27T10:09:00Z")], now)).toBe(10_000);
    expect([[none, cut("2026-12-27T10:07:00Z")], [none]].map((prs) => readAgainIn(prs, now))).toEqual([60_000, 60_000]);
  });
});
