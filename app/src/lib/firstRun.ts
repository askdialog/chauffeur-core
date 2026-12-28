// The first launch (docs/adr/first-launch-in-three-steps.md), without React: what the row of an agent
// says, the code to choose from, the examples to start with, and what bringing past work in makes.

import type { AgentKind, AgentUsage, ChosenRepo, ClaudeCodeImportResult, CodeFolder, RepoInfo } from "@chauffeur/protocol";
import { names } from "./format";
import { AGENT_NAMES, AGENTS } from "./models";
import { githubRepoRef, isAddress } from "./repoPicker";
import { planName } from "./usage";

// --- 1. the agent ---

/** The agents as someone new knows them. */
export const FIRST_NAMES: Record<AgentKind, string> = { ...AGENT_NAMES, claude: "Claude" };

export type AgentState =
  | { kind: "checking" }
  | { kind: "ready"; plan: string | null }
  | { kind: "signed_out" }
  /** Its sign-in page is open in the browser. */
  | { kind: "signing_in" }
  /** It was signed in: its service refuses that login now. */
  | { kind: "expired"; detail: string | null }
  | { kind: "not_installed"; detail: string }
  | { kind: "unread"; detail: string };

export function agentState(usage: AgentUsage | undefined, signingIn: boolean): AgentState {
  if (!usage) return { kind: "checking" };
  if (usage.not_installed) return { kind: "not_installed", detail: usage.not_installed };
  if (usage.account === "signed_in") return { kind: "ready", plan: usage.plan ? planName(usage.plan) : null };
  if (signingIn) return { kind: "signing_in" };
  if (usage.account === "signed_out") return usage.expired ? { kind: "expired", detail: usage.account_error } : { kind: "signed_out" };
  return usage.error ? { kind: "unread", detail: usage.error } : { kind: "checking" };
}

/** The agent to go on with: the one picked while it can work, else the first that can. */
export function agentToUse(usage: AgentUsage[] | null, picked: AgentKind | null): AgentKind | null {
  const ready = AGENTS.filter((agent) => usage?.some((one) => one.agent === agent && agentState(one, false).kind === "ready"));
  return picked && ready.includes(picked) ? picked : (ready[0] ?? null);
}

// --- 2. the code ---

/** At most this many repos come checked: they become the default ones, in every new workspace. */
const CHECKED_MAX = 2;
const DAY_MS = 86_400_000;

/** A repo to choose, on the forge, on this computer or both. */
export type CodeRow = {
  /** What tells it from the others, connected to the forge or not (`rowId`). */
  id: string;
  name: string;
  /** Whose it is, or where. */
  detail: string;
  /** When the user last worked in it here; null for one that is not here. */
  worked: string | null;
  /** Its last push, for one that is not here. */
  pushed: string | null;
  chosen: ChosenRepo;
};

/** `~/code/shop-web`. */
export const shortPath = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");

/** Its `owner/name`, in any case, else its folder. */
export const rowId = ({ repo, path }: Pick<ChosenRepo, "path"> & { repo?: string | null }): string => (repo ?? path ?? "").toLowerCase();
const at = (row: CodeRow) => Date.parse(row.worked ?? row.pushed ?? "") || 0;
/** Within the last seven days. */
const thisWeek = (row: CodeRow, now: number) => !!row.worked && now - Date.parse(row.worked) < 7 * DAY_MS;

/**
 * What the second step lists: with the forge connected, its repos (`repos`) with the folders cloned
 * from them, and apart the folders it does not know; else every folder. Those worked in this week
 * first, then the most recent. `words` names the forge and this machine ("GitHub", "this Mac").
 */
export function codeRows(repos: RepoInfo[] | null, folders: CodeFolder[], words: { forge: string; computer: string }, now: number): { forge: CodeRow[]; here: CodeRow[] } {
  const listed: CodeRow[] = (repos ?? [])
    .filter((repo) => repo.owner && !repo.local)
    .map((repo) => ({ id: rowId({ repo: repo.full_name }), name: repo.name, detail: repo.owner, worked: null, pushed: repo.pushed_at ?? null, chosen: { repo: repo.full_name } }));
  const here: CodeRow[] = [];
  for (const folder of folders) {
    const { path, repo, name } = folder;
    const id = rowId(folder);
    if (!repos || !repo) {
      const where = !repos && !repo ? `${shortPath(path)}, not on ${words.forge}` : shortPath(path);
      here.push({ id, name, detail: where, worked: folder.worked_at, pushed: null, chosen: { repo: repo ?? undefined, path } });
      continue;
    }
    const known = listed.findIndex((row) => row.id === id);
    const owner = repo.slice(0, repo.lastIndexOf("/"));
    // Its remote may write its name in another case than the forge.
    const { name: its = name, detail: whose = owner, chosen } = listed[known] ?? {};
    const row: CodeRow = { id, name: its, detail: `${whose}, also on ${words.computer}`, worked: folder.worked_at, pushed: null, chosen: { repo: chosen?.repo ?? repo, path } };
    if (known < 0) listed.push(row);
    else listed[known] = row;
  }
  const recentFirst = (a: CodeRow, b: CodeRow) => Number(thisWeek(b, now)) - Number(thisWeek(a, now)) || at(b) - at(a) || a.name.localeCompare(b.name);
  return { forge: listed.sort(recentFirst), here: here.sort(recentFirst) };
}

/** The rows checked at first: the default repos when there are some, else those worked in this week, two at most. */
export function checkedAtFirst(rows: CodeRow[], defaults: RepoInfo[], now: number): string[] {
  const chosen = rows.filter((row) => defaults.some((repo) => row.id === rowId({ repo: repo.full_name }) || (!!row.chosen.path && row.chosen.path === repo.clone_path)));
  if (chosen.length > 0) return chosen.map((row) => row.id);
  return rows
    .filter((row) => thisWeek(row, now))
    .sort((a, b) => at(b) - at(a))
    .slice(0, CHECKED_MAX)
    .map((row) => row.id);
}

/** What the search of the second step holds: a repo's link, a folder's path, the address of something else, or a part of a name. */
export function codeSearch(text: string): { repo: string } | { folder: string } | { address: true } | { name: string } {
  const typed = text.trim();
  if (/^[~/]/.test(typed)) return { folder: typed };
  const repo = githubRepoRef(typed);
  if (repo) return { repo };
  return isAddress(typed) ? { address: true } : { name: typed.toLowerCase() };
}

/** When it was: `today`, `yesterday`, `Monday`, `last week`, `this month`, `in November`, `in 2024`. */
export function dayInWords(iso: string | null, now: number): string {
  const then = new Date(iso ?? "");
  if (Number.isNaN(then.getTime())) return "";
  const today = new Date(now);
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(today) - midnight(then)) / DAY_MS);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return then.toLocaleDateString("en-US", { weekday: "long" });
  if (days < 14) return "last week";
  if (days < 31 && then.getMonth() === today.getMonth()) return "this month";
  return days < 330 ? `in ${then.toLocaleDateString("en-US", { month: "long" })}` : `in ${then.getFullYear()}`;
}

// --- 3. what to start with ---

export type Start = "ask" | "change" | "pick_up";

/** The repos chosen, in the order the user last worked in them here (`folders`), the others after. */
export function lastWorkedFirst(repos: RepoInfo[], folders: CodeFolder[]): RepoInfo[] {
  const rank = (repo: RepoInfo) => {
    const index = folders.findIndex((folder) => folder.path === repo.clone_path);
    return index < 0 ? folders.length : index;
  };
  return [...repos].sort((a, b) => rank(a) - rank(b));
}

/** The first message, ready to send as it is. */
export function example(start: Exclude<Start, "pick_up">, repo: string): string {
  return start === "ask"
    ? `How does ${repo} work? Tell me where to start reading, and what looks fragile to you.`
    : `Find one small thing to fix in ${repo}. Suggest it, and wait for my go-ahead.`;
}

export type PickUp = {
  /** A line per workspace it makes: the work left open, on its branch. */
  open: { key: string; title: string; detail: string }[];
  /** The rest, to read again: the titles by repo. */
  past: { repo: string; titles: string[] }[];
  /** What stays where it is, and why. */
  left: { key: string; title: string; reason: string }[];
  warnings: string[];
  conversations: number;
};

/** What bringing Claude Code's past work in makes, from its plan. */
export function pickUp(plan: ClaudeCodeImportResult): PickUp {
  // The plan lists them the most recent first.
  const titled = (ids: string[]) => plan.sessions.filter(({ id }) => ids.includes(id)).map(({ title }) => title);
  const open = plan.workspaces.map(({ name, branch, repos, sessions }, index) => {
    const [title, ...others] = titled(sessions);
    const more = others.length > 0 && `${others.length} more conversation${others.length === 1 ? "" : "s"}`;
    return { key: `${index}`, title: title ?? name, detail: [names(repos), branch, more].filter(Boolean).join(" · ") };
  });
  const past = plan.histories.map(({ repo, sessions }) => ({ repo, titles: titled(sessions) }));
  const left = plan.sessions
    .filter(({ outcome }) => outcome === "skipped" || outcome === "running" || outcome === "failed")
    .map(({ id, title, reason }) => ({ key: id, title, reason: reason ?? "" }));
  // One about a conversation left out says it again.
  const warnings = plan.warnings.filter((warning) => !left.some(({ title }) => warning.startsWith(`“${title}”`)));
  return { open, past, left, warnings, conversations: plan.sessions.filter(({ outcome }) => outcome === "import").length };
}
