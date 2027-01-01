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
import { forgeWords, hidesQuery, isForgeGroup, writes } from "./read-only-guard.ts";
import { pushesToProtected, reroutesPushes } from "./unattended-guard.ts";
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
  "This is a run of a Chauffeur routine: merging a pull request, pushing to a base branch, running a workflow, publishing " +
  "a release and changing a repository's settings are the user's. Say in your last message what is ready for it.";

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
  const unread = commands.some((simple) => hidesQuery(simple, command));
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
/** A server whose tools all act on repositories, by its name: there, a tool sends out unless its own name says that it reads or talks. */
const FORGE = /(^|[^a-z])(github|gitlab|gitea|forgejo|bitbucket)([^a-z]|$)|^(gh|git)([-_](mcp|server))?$/i;
/** `list_commits`, `pull_request_read`: Codex and Vibe do not say which tools their servers mark read-only. */
const FORGE_READS = /^(get|list|search|read|view|fetch|find|describe|show|query|check|count|compare|download)|_(get|list|read|search)$|^open_(pull|merge)_?requests$/i;
const FORGE_TALKS = /(issue|discussion|label|milestone|notification|gist|note|reaction|re_?run|cancel)/i;

/** The refusal of a tool by its name, unless its server marks it read-only. */
export function automationToolRefusal(toolName: string, guard: AutomationGuard, readOnly = false): string | undefined {
  if (readOnly || !toolName.startsWith("mcp__") || toolName.startsWith("mcp__chauffeur__")) return undefined;
  const at = toolName.lastIndexOf("__");
  const name = toolName.slice(at + 2);
  const sends = TOOL_SENDS.test(name) || (FORGE.test(toolName.slice("mcp__".length, at)) && !FORGE_READS.test(name) && !FORGE_TALKS.test(name));
  if (!sends || TOOL_TALKS.test(name) || lifted(guard)) return undefined;
  return /merge(?!_?request)|workflow|actions_run|release/i.test(name) ? MERGE_DENIAL : PROPOSE_DENIAL;
}

/** The other groups of `gh` and `glab` that change a repository or run what is in it; an alias, an extension or an unknown word hides which. */
const ON_REPO = new Set(["repo", "release", "workflow", "ci", "job", "schedule", "secret", "variable", "ruleset", "alias", "extension", "codespace", "agent-task", "stack", "ssh-key", "gpg-key", "deploy-key", "token", "securefile"]);
/** Those of their commands that stay on this machine, or only run again what ran. */
const HARMLESS = new Set(["repo clone", "repo set-default", "ci retry", "ci cancel", "job retry", "job cancel"]);
const OPENS = new Set(["create", "new", "for", "ready", "reopen"]);
const MERGES = new Set(["merge", "accept"]);
/** The calls of GitHub's and GitLab's APIs that merge, by path or by GraphQL mutation. */
const API_MERGES = /\/(pulls|merge_requests)\/[^/]+\/merge\b|\/merges\b|\b((merge|enqueue)PullRequest|enablePullRequestAutoMerge|mergeBranch)\b/;
/** Those that open a pull request, or write commits and branches; a comment or a review is neither. */
const API_SENDS = /\/(pulls|merge_requests)\/?($|\?)|\/(contents|git|repository)\/|\b((create|reopen)PullRequest|markPullRequestReadyForReview|createCommitOnBranch|(create|update)Ref)\b/;

/** Whether a simple command sends the workspace's change out, or merges one. */
function sendsOut(simple: SimpleCommand, command: string, protectedBranches: string[]): Sends {
  const { program, args } = simple;
  // A program named by a variable is read as each of those its words fit.
  if (program.includes("$")) {
    const fits = ["git", "gh", "glab"].filter((known) => known === "git" || isForgeGroup(known, forgeWords(known, args)[0] ?? ""));
    return fits.map((known) => sendsOut({ ...simple, program: known }, command, protectedBranches)).find(Boolean);
  }
  if (program === "git") {
    if (reroutesPushes(args)) return "merge";
    const { name, args: own } = gitSubcommand(args);
    if ((name !== "push" && name !== "send-pack") || own.includes("--dry-run") || own.includes("-n")) return undefined;
    return pushesToProtected(args, protectedBranches) ? "merge" : "change";
  }
  if (program === "chauffeur") {
    const verb = args.find((a) => !a.startsWith("-"));
    return verb === "merge" ? "merge" : verb === "pr" ? "change" : undefined;
  }
  if (program === "gh" || program === "glab") {
    const [group, verb = ""] = forgeWords(program, args);
    if (group === (program === "gh" ? "pr" : "mr")) return MERGES.has(verb) ? "merge" : OPENS.has(verb) ? "change" : undefined;
    if (group === undefined || !writes(simple, command)) return undefined;
    if (ON_REPO.has(group) || !isForgeGroup(program, group)) return HARMLESS.has(`${group} ${verb}`) ? undefined : "merge";
    if (group !== "api") return undefined;
    // A GraphQL mutation may come from a heredoc: read in the whole line.
    const call = verb === "graphql" ? command : verb;
    return apiSends(call);
  }
  if (!writes(simple, command)) return undefined;
  // An HTTP client: a read of the same address, with a token, is one too for the guard reused here.
  const url = args.find((a) => /^https?:\/\//.test(a));
  if (url && HTTP_SENDS.test(args.join(" "))) return apiSends(url);
  // What a file of options makes `curl` do cannot be read.
  if (program === "curl" && args.some((a) => /^(-[A-Za-z]*K|--config(=|$))/.test(a))) return "change";
  // `xargs`, `find -exec`, a script on standard input: what they run is read in the whole line.
  return SCRIPT_SENDS.test(command) ? "change" : undefined;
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
