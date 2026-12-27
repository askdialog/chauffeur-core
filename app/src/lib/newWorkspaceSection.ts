// The section a new workspace goes in, as the creation dialog (⌘N) offers it: the sections to
// choose from, where the workspace goes when none is chosen, the repos a section brings, and what
// the daemon would refuse. Mirrors its rules (`crates/chauffeurd/src/sections.rs`,
// `Workspaces::create`) so the dialog says them before creating.

import type { RepoInfo, RoutineInfo, SectionInfo, SectionChoice as SentChoice, WorkspaceInfo } from "@chauffeur/protocol";
import { names } from "./format";
import { FROM_SECTION, type RepoChoice, withDefaultsPlaced, withoutReposFrom, withReposFrom } from "./newWorkspace";
import { repoIdentity, repoKey } from "./repoPicker";
import { sidebarGroups } from "./workspaceOrder";

/**
 * What the user chose in the Section row, sent as it is with the creation. A section keeps the
 * name it had when chosen, to say which one was deleted since.
 */
export type SectionChoice =
  | Exclude<SentChoice, { kind: "section" }>
  | (Extract<SentChoice, { kind: "section" }> & { name: string });

/**
 * The weekly review's section for its fixes. Nothing in `SectionInfo` tells it (`reviews` marks
 * the daily reviews' only), so it goes by the name the daemon gives it (`SECTION_NAME` in
 * `reviews/code_fixes.rs`): once renamed, it is offered like any other.
 */
const REVIEW_FIXES = "review fixes";

/** The sidebar's own headings, which no section can be named after. */
const HEADINGS = ["pinned", "workspaces", "archived"];

/**
 * The sections a new workspace can go in, in the sidebar's order, with the number of workspaces
 * their headings show: all but those the daemon files its own workspaces in.
 */
export function offeredSections(
  workspaces: Record<string, WorkspaceInfo>,
  sections: SectionInfo[],
  routines: Record<string, RoutineInfo>,
): Array<{ section: SectionInfo; workspaces: number }> {
  return sidebarGroups(workspaces, sections, routines).flatMap((group) =>
    group.kind === "section" && !group.section.reviews && group.section.name.toLowerCase() !== REVIEW_FIXES
      ? [{ section: group.section, workspaces: group.rows.length }]
      : [],
  );
}

/** The section chosen as it is now, renamed or not; null when none is, or once it is deleted. */
export function chosenSection(choice: SectionChoice | null, sections: SectionInfo[]): SectionInfo | null {
  return (choice?.kind === "section" && sections.find((section) => section.id === choice.id)) || null;
}

/** What a draft chose, once its creation failed: the section it asked for may be there all the same, kept for another workspace. */
export function draftSection(choice: SectionChoice | null, sections: SectionInfo[]): SectionChoice | null {
  const made = choice?.kind === "new" ? sections.find((section) => section.name.toLowerCase() === sectionName(choice.name).toLowerCase()) : undefined;
  return made ? { kind: "section", id: made.id, name: made.name } : choice;
}

/** Whether the section is one repository's, which the sidebar names after it: its name is not said twice. */
const namedAfter = (section: SectionInfo, repo: string) => section.name.toLowerCase() === repo.toLowerCase();

/** The repos the section needs besides the chosen ones, and those it does not take: one chosen twice is taken once. */
function difference(section: SectionInfo, selection: string[], identity: (repo: string) => string): { missing: string[]; extra: string[] } {
  const required = section.repos ?? [];
  const left = new Set(required.map(identity));
  const extra = selection.filter((repo) => !left.delete(identity(repo)));
  return { missing: required.filter((repo) => left.has(identity(repo))), extra };
}

/**
 * Why the chosen repos cannot go in the section, and what makes them fit; null when they can. A
 * section with default repos takes exactly these, a manual one takes any.
 */
export function sectionMismatch(section: SectionInfo, selection: string[], repos: RepoInfo[]): { reason: string; fix: string } | null {
  if (!section.repos?.length) return null;
  const { missing, extra } = difference(section, selection, repoIdentity(repos));
  if (missing.length === 0 && extra.length === 0) return null;
  const written = (list: string[]) => list.map((repo) => repoKey(repo, repos));
  const required = written(section.repos);
  const all = required.length > 1 ? `exactly ${names(required)}` : `${namedAfter(section, required[0]) ? "its own repo" : required[0]} alone`;
  return {
    reason: `${section.name} takes ${all}`,
    fix: names([...(missing.length > 0 ? [`add ${names(written(missing))}`] : []), ...(extra.length > 0 ? [`remove ${names(extra)}`] : [])]),
  };
}

/** The section the daemon files the workspace in when none is chosen: the first with exactly these repos. */
export function matchingSection(sections: SectionInfo[], selection: string[], repos: RepoInfo[]): SectionInfo | null {
  const identity = repoIdentity(repos);
  return sections.find((section) => {
    const { missing, extra } = difference(section, selection, identity);
    return !!section.repos?.length && missing.length === 0 && extra.length === 0;
  }) ?? null;
}

/**
 * Another section chosen (null: none, or one not made yet): the repos the previous one had added
 * leave the choice and its own join it. The default repos nobody touched give way to them, and
 * come back once it is left.
 */
export function withSection(choice: RepoChoice, section: SectionInfo | null, repos: RepoInfo[]): RepoChoice {
  const required = (section?.repos ?? []).map((repo) => repoKey(repo, repos));
  const left = withoutReposFrom({ ...choice, required: [] }, FROM_SECTION);
  const own = withDefaultsPlaced({ ...left, required });
  return withReposFrom(own, FROM_SECTION, required.filter((repo) => !own.defaults.includes(repo)), repos);
}

/** The choice made to fit the section: exactly its repos, one removed by hand before included. */
export function withExactRepos(choice: RepoChoice, section: SectionInfo, repos: RepoInfo[]): RepoChoice {
  const identity = repoIdentity(repos);
  const required = new Set(section.repos?.map(identity));
  const { extra } = difference(section, choice.selection, identity);
  const selection = choice.selection.filter((repo) => !extra.includes(repo));
  const sources = new Map([...choice.sources].filter(([repo]) => selection.includes(repo)));
  const removed = choice.removed.filter((repo) => !required.has(identity(repo)));
  return withSection({ ...choice, selection, sources, removed }, section, repos);
}

/** Which of the repos chosen came with the section; null when none did. */
export function sectionReposNote(choice: RepoChoice, section: SectionInfo | null): string | null {
  const brought = choice.selection.filter((repo) => choice.sources.get(repo)?.every((source) => source === FROM_SECTION));
  if (!section || brought.length === 0) return null;
  if (brought.length === 1) return `${brought[0]} comes from ${namedAfter(section, brought[0]) ? "its section" : section.name}`;
  return `${names(brought)} come from ${section.name}`;
}

/** The name the daemon would keep of what was typed. */
export function sectionName(typed: string): string {
  return typed.trim().replace(/\s+/g, " ");
}

/** Why the daemon would refuse a new section this name; null when it would not, or while nothing is typed. */
export function sectionNameProblem(typed: string, sections: SectionInfo[]): string | null {
  const name = sectionName(typed);
  if (HEADINGS.includes(name.toLowerCase())) return `“${name}” is already a heading of the sidebar: pick another name.`;
  const taken = sections.find((section) => section.name.toLowerCase() === name.toLowerCase());
  return taken ? `A section is already named ${taken.name}: pick another name.` : null;
}

/** What the row says beside its control: where the workspace goes, unless the section chosen says it. */
export function sectionNote(choice: SectionChoice | null, sections: SectionInfo[], matching: SectionInfo | null): string | null {
  if (choice?.kind === "new") return "new, created with the workspace";
  const matches = `matches ${matching?.repos?.length === 1 ? "this repo" : "these repos"}`;
  if (choice?.kind === "none" && matching) return `it goes to Workspaces, though ${matching.name} ${matches}`;
  const place = matching ? `it goes to ${matching.name}, which ${matches}` : "it goes to Workspaces";
  if (choice?.kind !== "section") return `otherwise ${place}`;
  return chosenSection(choice, sections) ? null : `${choice.name} was deleted: choose another, or ${place}`;
}
