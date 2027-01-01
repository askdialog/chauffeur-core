// The guard of a chat in a workspace a weekly review made to prepare a code fix without the user
// (docs/adr/reviews-subjects-and-decisions.md). Its agent commits and pushes its own branch and
// opens a draft pull request; it never merges, never marks a pull request ready, never closes one,
// never pushes to a base branch, and never writes to GitHub or GitLab otherwise; of other MCP
// servers, it only calls the tools they mark read-only. The read-only guard's reading of GitHub and
// GitLab writes is reused.
//
// A guard rail on what the agent writes, not a sandbox: a program that reaches GitHub by itself (a
// script of the repo, a `git push` with no destination from a base branch checked out) is not seen.

import { forgeWords, gitConfigOverrides, gitWrites, writes } from "./read-only-guard.ts";
import { gitSubcommand, simpleCommands } from "./worktree-guard.ts";

export const UNATTENDED_DENIAL =
  "This workspace prepares a review's fix without the user: open its pull request as a draft (`gh pr create --draft`, `glab mr create --draft`) and stop there. " +
  "Merging, marking a pull request ready, closing one, pushing to a base branch and any other change on GitHub, GitLab or another system are the user's: say in your last message what you would have done.";

export const UNATTENDED_TOOL_DENIAL =
  "This workspace prepares a review's fix without the user: tools that change other systems are not used here, only those their server marks read-only. Say in your last message what you would have done with it.";

/** `gh pr edit` options that change only the pull request's own text. */
const TEXT_ONLY = new Set(["-t", "--title", "-b", "--body", "-F", "--body-file"]);

/** The refusal of a shell command, or undefined to let it run. */
export function unattendedRefusal(command: string, protectedBranches: string[]): string | undefined {
  for (const simple of simpleCommands(command)) {
    const { program, args } = simple;
    if (program === "git") {
      if (pushesToProtected(args, protectedBranches) || reroutesPushes(args)) return UNATTENDED_DENIAL;
      continue;
    }
    // The daemon refuses it too for this workspace; any other workspace is not the agent's to merge.
    if (program === "chauffeur" && args.find((a) => !a.startsWith("-")) === "merge") return UNATTENDED_DENIAL;
    if ((program === "gh" || program === "glab") && allowedForgeWrite(program, args)) continue;
    if (writes(simple, command)) return UNATTENDED_DENIAL;
  }
  return undefined;
}

/**
 * The refusal of a tool by its name: an MCP tool that is not Chauffeur's own, unless its server
 * marks it read-only (`readOnlyHint`), which reads another system without changing it.
 */
export function unattendedToolRefusal(toolName: string, readOnly = false): string | undefined {
  return toolName.startsWith("mcp__") && !toolName.startsWith("mcp__chauffeur__") && !readOnly ? UNATTENDED_TOOL_DENIAL : undefined;
}

/** A draft opened, or its own title and description edited. */
function allowedForgeWrite(program: string, args: string[]): boolean {
  const [group, verb] = forgeWords(program, args);
  const options = args.filter((a) => a.startsWith("-")).map((a) => a.split("=")[0] as string);
  const request = program === "gh" ? "pr" : "mr";
  if (group !== request) return false;
  // `--draft=false` is a ready one: only the bare flag, or `=true`, opens a draft.
  if (verb === "create") return args.some((a) => a === "--draft" || a === "--draft=true" || (program === "gh" && a === "-d"));
  if (verb === "edit" && program === "gh") return options.length > 0 && options.every((o) => TEXT_ONLY.has(o));
  return false;
}

/** A setting that hides a push behind another word, or sends one elsewhere than it says. */
const REROUTES = /^(alias\.|url\.|remote\.pushdefault=|remote\..*\.(push|mirror|url|pushurl)=|branch\..*\.(merge|remote|pushremote)=|push\.default=(upstream|tracking|matching))/i;

/** Whether `git config`, or `git -c`, makes such a setting. */
export function reroutesPushes(all: string[]): boolean {
  const { name, args } = gitSubcommand(all);
  const words = name === "config" && gitWrites(all) ? args.filter((a) => !a.startsWith("-")) : [];
  return [...gitConfigOverrides(all), ...words.map((word, i) => `${word}=${words[i + 1] ?? ""}`)].some((setting) => REROUTES.test(setting));
}

/**
 * `git push` that names a protected branch as a destination, deletes a ref, pushes every branch,
 * or asks GitLab to make or merge a merge request (`-o merge_request.…`); `git send-pack`, which
 * names its remote and its branches the same way, too. A push without a refspec pushes the
 * checked-out branch, the workspace's own.
 */
export function pushesToProtected(all: string[], protectedBranches: string[]): boolean {
  const { name, args } = gitSubcommand(all);
  if (name !== "push" && name !== "send-pack") return false;
  const withValue = new Set(["--receive-pack", "--exec"]);
  const positional: string[] = [];
  // With `--repo`, the remote is named there: every word is a refspec.
  let remoteNamed = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    const pushOption = arg === "-o" || arg === "--push-option" ? args[++i] : /^(?:-o|--push-option=)(.+)$/.exec(arg)?.[1];
    if (pushOption !== undefined) {
      if (/^merge_request\./i.test(pushOption)) return true;
      continue;
    }
    if (arg === "--repo") {
      remoteNamed = true;
      i++;
    } else if (arg.startsWith("--repo=")) remoteNamed = true;
    else if (withValue.has(arg)) i++;
    else if (["--all", "--branches", "--mirror", "--delete", "--prune"].includes(arg)) return true;
    else if (/^-[A-Za-z]*d/.test(arg) && !arg.startsWith("--")) return true;
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  return positional.slice(remoteNamed ? 0 : 1).some((refspec) => {
    const spec = refspec.replace(/^\+/, "");
    if (spec.startsWith(":")) return true;
    const destination = (spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec).replace(/^(refs\/)?heads\//, "");
    // A pattern (`refs/heads/*`) may reach a protected branch: refused, as a variable is.
    return /[$*?[]/.test(destination) || protectedBranches.includes(destination);
  });
}
