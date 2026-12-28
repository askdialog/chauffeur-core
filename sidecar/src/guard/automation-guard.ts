// The guard of a routine's run (docs/adr/automations-propose.md): it proposes a change to the code,
// and sends it out once the user said yes, or wrote in the chat (the daemon then writes the file
// that lifts the guard). Until then it merges nothing, pushes nothing and opens no pull request,
// but for a change that only touches documentation or translated texts, or only adds tests.
//
// A guard rail on what the agent writes, not a sandbox, as unattended-guard.ts: a script that
// pushes by itself is not seen.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { z } from "zod";
import type { AutomationGuard, GuardedTree } from "../protocol.ts";
import { forgeWords, writes } from "./read-only-guard.ts";
import { pushesToProtected } from "./unattended-guard.ts";
import { gitSubcommand, type SimpleCommand, simpleCommands } from "./worktree-guard.ts";

export const PROPOSE_DENIAL =
  "This is a run of a Chauffeur routine: a change to the code goes out only after the user's yes. Call `propose_change` " +
  "with it (or `record_answer`, if they already answered your proposal in this chat), then end your turn: the change " +
  "stays in this workspace meanwhile. Only a change that touches nothing but documentation or translated texts, or " +
  "only adds tests, goes out without asking.";

export const COMMIT_FIRST_DENIAL =
  "This is a run of a Chauffeur routine: what goes out is read from the commits already made. Commit first, then push or " +
  "open the pull request in a command of its own.";

export const FILE_QUERY_DENIAL =
  "This is a run of a Chauffeur routine: what a GraphQL query read from a file does cannot be told here. Write it in the " +
  "command (`-f query='…'`), or give it on standard input with a heredoc (`-F query=@-`).";

export const MERGE_DENIAL =
  "This is a run of a Chauffeur routine: merging a pull request and pushing to a base branch are the user's. Say in " +
  "your last message what is ready to be merged.";

const GUARD = z.object({
  protected_branches: z.array(z.string()),
  trees: z.array(z.object({ path: z.string(), base: z.string() })),
  lifted_by: z.array(z.string()),
});

/** The guard as the daemon gives it, or as Codex's hook reads it back from its command line. */
export const automationGuard = (value: unknown): AutomationGuard | undefined => GUARD.safeParse(value).data;

type Sends = "change" | "merge" | undefined;

/** The refusal of a shell command, or undefined to let it run. */
export function automationRefusal(command: string, guard: AutomationGuard, changes: Changes = changedFiles): string | undefined {
  const commands = simpleCommands(command);
  const sends = commands.map((simple) => sendsOut(simple, command, guard.protected_branches));
  const last = sends.findLastIndex(Boolean);
  const unread = commands.some(queriesFromFile);
  if ((last < 0 && !unread) || lifted(guard)) return undefined;
  if (sends.includes("merge")) return MERGE_DENIAL;
  if (unread) return FILE_QUERY_DENIAL;
  const changed = guard.trees.map(changes);
  if (!changed.every((files) => files?.every(goesAlone))) return PROPOSE_DENIAL;
  // The commits read above are not yet those this command would send.
  if (commands.slice(0, last).some(movesHead)) return COMMIT_FIRST_DENIAL;
  // With no commit in the run's worktrees, what goes out was written somewhere this cannot read.
  return changed.some((files) => files?.length) ? undefined : PROPOSE_DENIAL;
}

const lifted = (guard: AutomationGuard): boolean => guard.lifted_by.some((file) => existsSync(file));

const MOVES_HEAD = new Set(["commit", "merge", "rebase", "cherry-pick", "revert", "am", "reset", "pull", "checkout", "switch", "branch", "update-ref"]);
const movesHead = ({ program, args }: SimpleCommand): boolean => program === "git" && MOVES_HEAD.has(gitSubcommand(args).name ?? "");

/** An MCP tool that opens or merges a pull request, or commits to a repository, by its name: the plural (`open_pull_requests`) lists them. */
const TOOL_SENDS = /((create|open|merge|enable).*(pull|merge)_?request(?!s)|(pull|merge)_?request.*merge|push_?files?|create_?or_?update_?file)/i;
/** What only talks about one. */
const TOOL_TALKS = /(review|comment)/i;

/** The refusal of a tool by its name, unless its server marks it read-only. */
export function automationToolRefusal(toolName: string, guard: AutomationGuard, readOnly = false): string | undefined {
  if (readOnly || !toolName.startsWith("mcp__") || toolName.startsWith("mcp__chauffeur__")) return undefined;
  const name = toolName.slice(toolName.lastIndexOf("__") + 2);
  if (!TOOL_SENDS.test(name) || TOOL_TALKS.test(name) || lifted(guard)) return undefined;
  return /merge/i.test(name) && !/merge_?request/i.test(name) ? MERGE_DENIAL : PROPOSE_DENIAL;
}

const OPENS = new Set(["create", "new", "for", "ready", "reopen"]);
const MERGES = new Set(["merge", "accept"]);
/** The calls of GitHub's and GitLab's APIs that merge, by path or by GraphQL mutation. */
const API_MERGES = /\/(pulls|merge_requests)\/[^/]+\/merge\b|\/merges\b|\b((merge|enqueue)PullRequest|enablePullRequestAutoMerge|mergeBranch)\b/;
/** Those that open a pull request, or write commits and branches; a comment or a review is neither. */
const API_SENDS = /\/(pulls|merge_requests)\/?($|\?)|\/(contents|git|repository)\/|\b((create|reopen)PullRequest|markPullRequestReadyForReview|createCommitOnBranch|(create|update)Ref)\b/;

/** Whether a simple command sends the workspace's change out, or merges one. */
function sendsOut(simple: SimpleCommand, command: string, protectedBranches: string[]): Sends {
  const { program, args } = simple;
  if (program === "git") {
    const { name, args: own } = gitSubcommand(args);
    if ((name !== "push" && name !== "send-pack") || own.includes("--dry-run") || own.includes("-n")) return undefined;
    // `send-pack` names its remote and its branches as `push` does.
    return pushesToProtected(["push", ...own], protectedBranches) ? "merge" : "change";
  }
  if (program === "chauffeur") {
    const verb = args.find((a) => !a.startsWith("-"));
    return verb === "merge" ? "merge" : verb === "pr" ? "change" : undefined;
  }
  if (program === "gh" || program === "glab") {
    const [group, verb = ""] = forgeWords(program, args);
    if (group === (program === "gh" ? "pr" : "mr")) return MERGES.has(verb) ? "merge" : OPENS.has(verb) ? "change" : undefined;
    if (group !== "api" || !writes(simple, command)) return undefined;
    // A GraphQL mutation may come from a heredoc: read in the whole line.
    const call = verb === "graphql" ? command : verb;
    return apiSends(call);
  }
  if (!writes(simple, command)) return undefined;
  // An HTTP client: a read of the same address, with a token, is one too for the guard reused here.
  const url = args.find((a) => /^https?:\/\//.test(a));
  if (url && HTTP_SENDS.test(args.join(" "))) return apiSends(url);
  // `xargs`, `find -exec`, a script on standard input: what they run is read in the whole line.
  return SCRIPT_SENDS.test(command) ? "change" : undefined;
}

/** A GraphQL query given by file (`-F query=@file`, `--input file`); `-`, the standard input, is no file. */
function queriesFromFile({ program, args }: SimpleCommand): boolean {
  if ((program !== "gh" && program !== "glab") || forgeWords(program, args).slice(0, 2).join(" ") !== "api graphql") return false;
  return args.some((arg, i) => /^((-F|--field=)?query=@|--input=)(?!-$)/.test(arg) || (arg === "--input" && args[i + 1] !== "-"));
}
const apiSends = (call: string): Sends => (API_MERGES.test(call) ? "merge" : API_SENDS.test(call) ? "change" : undefined);
/** A method that writes, or a body, on the command line of an HTTP client. */
const HTTP_SENDS = /(\b|-[a-z]*X)(POST|PUT|PATCH)\b|(^|\s)(-d|--data\S*|--json|--post-(data|file)\S*)(\s|$)/i;
/** `git push`, `gh pr create` in a script, as words or as a list of them (`["git", "push"]`), options between. */
const SCRIPT_SENDS = (() => {
  const gap = String.raw`["'\s,]+`;
  const options = String.raw`(?:-\S+${gap}(?:[^-\s"',]\S*${gap})?)*`;
  return new RegExp(String.raw`\bgit${gap}${options}push\b|\b(?:gh|glab)${gap}${options}(?:pr|mr)${gap}(?:create|new|ready|merge)\b`);
})();

/** A file the commits of a worktree change. */
export interface ChangedFile {
  path: string;
  /** Lines it loses; null for a file that is not text. */
  removed: number | null;
}

/** What the commits of a worktree change since they left its base; undefined when that cannot be read. */
export type Changes = (tree: GuardedTree) => ChangedFile[] | undefined;

function changedFiles({ path, base }: GuardedTree): ChangedFile[] | undefined {
  const diff = spawnSync("git", ["-C", path, "diff", "--no-renames", "--numstat", "-z", `${base}...HEAD`], { encoding: "utf8", timeout: 10_000 });
  if (diff.status !== 0) return undefined;
  return diff.stdout
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [, removed = "", ...file] = line.split("\t");
      return { path: file.join("\t"), removed: removed === "-" ? null : Number(removed) };
    });
}

/** What tells agents how to work: a change to it is asked for, however it is written. */
const STEERS_AGENTS = /(^|\/)(claude|agents|skill)(\.local)?\.md$|(^|\/)\.(claude|agents|codex|cursor|github|chauffeur)\//i;
const DOCUMENTATION = /\.(md|mdx|markdown|rst|adoc)$|(^|\/)docs?\/.*\.(txt|png|jpe?g|gif|webp|svg)$/i;
const TEXTS = /(^|\/)(locales?|i18n|l10n|translations?)\/.*\.(json|ya?ml|properties|strings|stringsdict)$|\.(po|pot|xliff?|arb|ftl)$/i;
const TESTS = /(^|\/)(tests?|__tests__|spec|__snapshots__)\/|\.(test|spec)\.\w+$|_test\.\w+$|(^|\/)test_[^/]+\.py$/i;

/** Whether a changed file needs no yes: documentation, translated texts, or tests that only gain lines. */
export function goesAlone({ path, removed }: ChangedFile): boolean {
  if (STEERS_AGENTS.test(path)) return false;
  return DOCUMENTATION.test(path) || TEXTS.test(path) || (TESTS.test(path) && removed === 0);
}
