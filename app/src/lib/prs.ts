// The workspace's pull requests, as the app offers to merge them, one at a time.

import type { MergeMethod, PrInfo, PrReadFailure } from "@chauffeur/protocol";
import { forgeWords, type ForgeWords } from "./forge";
import { clockTime } from "./format";

/** `detail` names a change as its forge does: `one commit per PR` on GitHub, per MR on GitLab. */
export const MERGE_METHODS: Array<{ id: MergeMethod; label: string; detail: (short: string) => string }> = [
  { id: "squash", label: "Squash and merge", detail: (short) => `one commit per ${short}` },
  { id: "merge", label: "Create a merge commit", detail: () => "every commit kept" },
  { id: "rebase", label: "Rebase and merge", detail: () => "the commits replayed" },
];

/** The open PR among `prs` that `pr` is stacked on: the one of its repo whose branch it merges into. */
export function stackedOn(pr: PrInfo, prs: PrInfo[]): PrInfo | undefined {
  return prs.find((other) => other.state === "OPEN" && other.repo === pr.repo && other.branch === pr.pr_base_branch);
}

/** The open PRs among `prs` stacked on `pr`. */
export function stackedAbove(pr: PrInfo, prs: PrInfo[]): PrInfo[] {
  return prs.filter((other) => stackedOn(other, prs) === pr);
}

/** The methods every PR's repo allows (all of them while unknown). */
export function commonMethods(prs: PrInfo[]): MergeMethod[] {
  return MERGE_METHODS.map((m) => m.id).filter((id) => prs.every((pr) => pr.merge_methods.length === 0 || pr.merge_methods.includes(id)));
}

/** Why `pr` cannot be merged on its own now, or null when it can: it is open and not a draft, it is
 * not stacked on another open PR of `prs` (merged first), its checks pass (or it has none), no
 * review blocks it, it has no conflict, nothing else the forge reports blocks it, and the user may
 * merge into the repo. `words` name the forge (GitHub unless the installation is set to GitLab). */
export function mergeBlocker(pr: PrInfo, prs: PrInfo[], words: ForgeWords = forgeWords("github")): string | null {
  if (pr.state !== "OPEN") return "is not open";
  if (pr.is_draft) return "is a draft";
  const below = stackedOn(pr, prs);
  if (below) return `stacked on ${words.number(below.number)}, to merge first`;
  if (pr.can_merge === false) return "you cannot merge into this repo";
  if (pr.checks === "FAILURE") return "checks failed";
  if (pr.checks === "PENDING") return "checks are running";
  if (pr.review_decision === "CHANGES_REQUESTED") return "changes requested";
  if (pr.review_decision === "REVIEW_REQUIRED") return "review required";
  if (pr.mergeable === "CONFLICTING") return `conflicts with ${pr.pr_base_branch ?? pr.base_branch}`;
  if (pr.merge_blocker) return pr.merge_blocker;
  if (pr.mergeable !== "MERGEABLE") return `${words.name} is still checking for conflicts`;
  return null;
}

/** Whether the forge could never be asked if the worktree has a PR. */
export const prUnknown = (pr: PrInfo): boolean => !!pr.read_failure && !pr.read_failure.read_at;

/** What a worktree says in the place of its PR: that it has none, or that it could not be read. */
export function noPrText(pr: PrInfo, words: ForgeWords): string {
  return prUnknown(pr) ? `${words.short} not read` : `no ${words.short}`;
}

/** Why the forge did not answer for a PR, and as of when what is told of it is; null when it answered. */
export function readFailureText({ read_failure: failure }: PrInfo): string | null {
  if (!failure) return null;
  return `${failure.read_at ? `As of ${clockTime(failure.read_at)}, not read since` : "Could not be read"}: ${failure.error}`;
}

/** How long the forge gives no answer before the app says so by itself: cut for a moment, nothing changes. */
const LASTING_MS = 2 * 60_000;

/** The failure to tell a user who asked for nothing, if any. */
export function lastingFailure(prs: PrInfo[], now: number): PrReadFailure | undefined {
  return prs.flatMap((pr) => pr.read_failure ?? []).find((failure) => now - Date.parse(failure.since) >= LASTING_MS);
}

/** How long until the header reads its PRs again: soon while the forge may just be cut for a moment, since none it could not read is offered to merge. */
export function readAgainIn(prs: PrInfo[], now: number): number {
  return prs.some((pr) => pr.read_failure) && !lastingFailure(prs, now) ? 10_000 : 60_000;
}

/** `web`, or `abc-3214 · web` for a PR of an agent's worktree. */
export function prLabel(pr: PrInfo): string {
  return pr.group ? `${pr.group} · ${pr.repo}` : pr.repo;
}
