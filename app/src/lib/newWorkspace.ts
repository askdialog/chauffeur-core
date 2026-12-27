// The creation dialog's logic (⌘N): the branch it will create, the repos a ticket brought, the
// notice that a ticket starts, and the field a refusal names. Mirrors the daemon's rules
// (`crates/chauffeurd/src/slug.rs`, `Workspaces::create`) so the dialog shows them before creating.

import type { LinearIssue, RepoInfo } from "@chauffeur/protocol";
import { repoIdentity, repoKey } from "./repoPicker";
import { RpcCallError } from "./rpc";

export type CreateKind = "workspace" | "explore" | "design";

/** What a linked ticket brought, kept beside its `TicketRef`. */
export type LinkedTicket = Pick<LinearIssue, "identifier" | "branch_name" | "state" | "state_type" | "repos">;

const ACCENTS: Record<string, string> = {
  à: "a", â: "a", ä: "a", á: "a",
  é: "e", è: "e", ê: "e", ë: "e",
  î: "i", ï: "i", í: "i",
  ô: "o", ö: "o", ó: "o",
  ù: "u", û: "u", ü: "u", ú: "u",
  ç: "c",
};

/** The daemon's `slugify`: ASCII letters and digits, lower-cased, runs of others as one `-`. */
export function slugify(text: string, max: number): string {
  let out = "";
  let dash = false;
  for (const raw of text) {
    const c = ACCENTS[raw] ?? raw;
    if (/^[A-Za-z0-9]$/.test(c)) {
      if (dash && out) out += "-";
      out += c.toLowerCase();
      dash = false;
    } else {
      dash = true;
    }
  }
  if (out.length > max) out = out.slice(0, max).replace(/-+$/, "");
  return out;
}

/** The branches' prefix: the setting, else the GitHub login, else `chauffeur`. */
export function branchPrefix(settings: { branch_prefix: string; github_login: string | null } | null): string {
  return settings?.branch_prefix || settings?.github_login || "chauffeur";
}

export type BranchPreview =
  /** No branch: an exploration's or a design's checkouts. */
  | { kind: "none" }
  /** Known in full; `from` says where it comes from. */
  | { kind: "known"; branch: string; from: string | null }
  /** The prefix is known, the rest is named later. */
  | { kind: "later"; prefix: string; note: string };

/**
 * The branch `workspace.create` will make, in the daemon's order: typed, a child's
 * `<ID>/<title>`, one ticket's Linear branch, the name typed, one ticket's id and title, an
 * imported share's title, else named from the first prompt.
 */
export function branchPreview({
  kind,
  prefix,
  branch,
  name,
  child,
  tickets,
  linked,
  shareTitle,
}: {
  kind: CreateKind;
  prefix: string;
  branch: string;
  name: string;
  child: boolean;
  /** The picked tickets: identifiers and titles. */
  tickets: Array<{ identifier: string; title: string | null }>;
  linked: Record<string, LinkedTicket>;
  shareTitle: string | null;
}): BranchPreview {
  if (kind !== "workspace") return { kind: "none" };
  if (branch.trim()) return { kind: "known", branch: branch.trim(), from: null };
  const ticket = tickets.length === 1 ? tickets[0] : null;
  if (child && ticket) {
    return {
      kind: "known",
      branch: ticket.title ? `${ticket.identifier}/${slugify(ticket.title, 50)}` : ticket.identifier,
      from: `from ${ticket.identifier}`,
    };
  }
  const linearBranch = ticket ? linked[ticket.identifier]?.branch_name : null;
  if (ticket && linearBranch) return { kind: "known", branch: linearBranch, from: `from ${ticket.identifier} in Linear` };
  if (name.trim()) return { kind: "known", branch: `${prefix}/${slugify(name, 60)}`, from: null };
  if (ticket) {
    const id = slugify(ticket.identifier, 20);
    const title = ticket.title ? slugify(ticket.title, 40) : "";
    return { kind: "known", branch: `${prefix}/${title ? `${id}-${title}` : id}`, from: `from ${ticket.identifier}` };
  }
  if (shareTitle) return { kind: "known", branch: `${prefix}/${slugify(`${shareTitle} (fork)`, 60)}`, from: null };
  return { kind: "later", prefix: `${prefix}/`, note: "named from the first prompt" };
}

/** The repos chosen, and why each one is there. */
export type RepoChoice = {
  selection: string[];
  /**
   * What names each repo the user did not pick: linked tickets, and `FROM_SECTION`. It goes with
   * the last of them. No plain object: a repo may be called `constructor`.
   */
  sources: ReadonlyMap<string, string[]>;
  /**
   * The default repos nobody touched, in order. Those that the section chosen does not take are out
   * of the selection until it is left, unless a ticket names them.
   */
  defaults: string[];
  /** The repos of the section chosen, the only ones it takes; empty when it takes any, or none is chosen. */
  required: string[];
  /** Removed by hand: out, whatever names them, until picked again. */
  removed: string[];
};

/** What names the repos of the workspace's section; no ticket has this id. */
export const FROM_SECTION = "section";

/** Whether a default repo nobody touched is there by itself: the section takes any repo, or this one. */
function byDefault({ defaults, required }: RepoChoice, repo: string): boolean {
  return defaults.includes(repo) && (required.length === 0 || required.includes(repo));
}

/** The default repos nobody touched put where they go: first, or out of a section that takes others. */
export function withDefaultsPlaced(choice: RepoChoice): RepoChoice {
  const there = choice.defaults.filter((repo) => byDefault(choice, repo) || choice.sources.has(repo));
  return { ...choice, selection: [...there, ...choice.selection.filter((repo) => !choice.defaults.includes(repo))] };
}

/**
 * A ticket linked, or a section chosen: the repos it names join the choice, for as long as
 * something names them. One the user picked is theirs, and stays; one they removed stays out.
 */
export function withReposFrom(choice: RepoChoice, source: string, repos: string[], catalog: RepoInfo[]): RepoChoice {
  const identity = repoIdentity(catalog);
  return repos.reduce((current, repo) => {
    const same = (key: string) => identity(key) === identity(repo);
    const there = current.selection.find(same);
    const picked = there && !current.sources.has(there) && !current.defaults.includes(there);
    if (picked || current.removed.some(same)) return current;
    const key = there ?? repoKey(repo, catalog);
    return {
      ...current,
      selection: there ? current.selection : [...current.selection, key],
      sources: new Map(current.sources).set(key, [...new Set([...(current.sources.get(key) ?? []), source])]),
    };
  }, choice);
}

/** A ticket unlinked, or a section left: the repos that nothing else names go with it, except those there by default. */
export function withoutReposFrom(choice: RepoChoice, source: string): RepoChoice {
  const sources = new Map(
    [...choice.sources]
      .map(([repo, from]) => [repo, from.filter((other) => other !== source)] as const)
      .filter(([, from]) => from.length > 0),
  );
  const selection = choice.selection.filter((repo) => !choice.sources.has(repo) || sources.has(repo) || byDefault(choice, repo));
  return { ...choice, selection, sources };
}

/** The ticket a repo's chip names: one that brought it, not one that names a repo there anyway. */
export function ticketOf(choice: RepoChoice, repo: string): string | undefined {
  return byDefault(choice, repo) ? undefined : choice.sources.get(repo)?.find((source) => source !== FROM_SECTION);
}

/**
 * A repo toggled by hand: it is the user's own from then on, in the place of the same one named
 * otherwise, or out for good. So is the choice: the default repos that gave way to the section do
 * not come back.
 */
export function toggledRepo(choice: RepoChoice, repo: string, catalog: RepoInfo[]): RepoChoice {
  const identity = repoIdentity(catalog);
  const removing = choice.selection.includes(repo);
  const other = (key: string) => (removing ? key !== repo : identity(key) !== identity(repo));
  return {
    ...choice,
    selection: [...choice.selection.filter(other), ...(removing ? [] : [repo])],
    sources: new Map([...choice.sources].filter(([key]) => other(key))),
    defaults: choice.defaults.filter((key) => other(key) && byDefault(choice, key)),
    removed: removing ? [...choice.removed, repo] : choice.removed.filter(other),
  };
}

/** Whether creating moves `ticket` to In Progress: the setting is on, the work changes code,
 *  and the ticket has not started (nor ended). */
export function startsTicket(ticket: LinkedTicket | undefined, startTickets: boolean, kind: CreateKind): boolean {
  if (!ticket || !startTickets || kind !== "workspace") return false;
  return !["started", "completed", "canceled"].includes(ticket.state_type ?? "");
}

/** Where an exploration's repos are checked out: their shared base branch, when they share one. */
export function checkoutBranch(repos: RepoInfo[] | null, selection: string[]): string | null {
  const branches = new Set(selection.map((key) => repos?.find((r) => r.key === key)?.default_branch ?? null));
  if (branches.size !== 1) return null;
  const [branch] = branches;
  return branch ? `origin/${branch}` : null;
}

/** A refusal of `workspace.create` that names the branch, with the name it suggests instead. */
export function branchErrorOf(error: unknown): { suggestion: string | null } | null {
  if (!(error instanceof RpcCallError) || typeof error.data !== "object" || error.data === null) return null;
  const data = error.data as { field?: unknown; suggestion?: unknown };
  if (data.field !== "branch") return null;
  return { suggestion: typeof data.suggestion === "string" ? data.suggestion : null };
}

/** The one-line explanation under the kind switch. */
export const KIND_HINTS: Record<CreateKind, string> = {
  workspace: "Its own branch in each repo. Agents change code and open PRs.",
  explore: "Repos at their base branch, ready in seconds. Agents read and explain; nothing changes.",
  design: "Screens drawn by an agent on a canvas. The code stays unchanged.",
};

/** A link to a colleague's shared design (`<service>/s/<id>`), as a take-over reads it. */
export function isDesignShareLink(text: string): boolean {
  return /^https?:\/\/\S*\/s\/[0-9a-f]{8,}(?:[/?#]\S*)?$/i.test(text.trim());
}

/** A link to a colleague's shared workspace (`<service>/w/<id>`). */
export function isWorkspaceShareLink(text: string): boolean {
  return /^https?:\/\/[^/\s]+\/w\/[0-9a-f]{8,64}\/?$/i.test(text.trim());
}

/** A public Claude artifact link, without credentials or a custom port. */
export function isClaudeArtifactLink(text: string): boolean {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" && url.hostname === "claude.ai" && !url.port && !url.username && !url.password
      && /^\/artifact\/[A-Za-z0-9-]+\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}
