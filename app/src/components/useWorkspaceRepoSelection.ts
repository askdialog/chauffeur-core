import type { SectionInfo } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { type RepoChoice, ticketOf, toggledRepo, withoutReposFrom, withReposFrom } from "@/lib/newWorkspace";
import { withExactRepos, withSection } from "@/lib/newWorkspaceSection";
import { repoKey } from "@/lib/repoPicker";
import { useRepoCatalog } from "@/state/repos";

/** `selection` null: the default repos. */
type InitialChoice = Partial<Omit<RepoChoice, "selection">> & { selection: string[] | null };
/** The default repos are not known yet: the section chosen meanwhile waits for them. */
type Loading = { selection: null; section: SectionInfo | null };

const NONE: RepoChoice = { selection: [], sources: new Map(), defaults: [], required: [], removed: [] };

export function useWorkspaceRepoSelection(initial: InitialChoice) {
  const { repos, error } = useRepoCatalog();
  const [choice, setChoice] = useState<RepoChoice | Loading>(() =>
    initial.selection ? { ...NONE, ...initial, selection: initial.selection } : { selection: null, section: null });
  const pending = choice.selection === null;
  const catalog = repos ?? [];
  /** The choice once the default repos are known; a repo picked or brought before keeps them out. */
  const loaded = (current: RepoChoice | Loading, defaults: string[]): RepoChoice =>
    current.selection === null ? withSection({ ...NONE, selection: defaults, defaults }, current.section, catalog) : current;
  useEffect(() => {
    if (!pending || (!repos && !error)) return;
    setChoice((current) => loaded(current, repos?.filter((repo) => repo.is_default).map((repo) => repo.key) ?? []));
  }, [pending, repos, error]);
  const update = (change: (current: RepoChoice) => RepoChoice) => setChoice((current) => change(loaded(current, [])));
  const known = choice.selection === null ? NONE : choice;
  return {
    ...known,
    // One chosen before the catalog says that it was renamed shows its new name.
    selection: known.selection.map((repo) => repoKey(repo, catalog)),
    repos,
    pending,
    empty: !pending && known.selection.length === 0,
    ticketOf: (repo: string) => ticketOf(known, repo),
    toggle: (repo: string) => update((current) => toggledRepo(current, repo, catalog)),
    addTicket: (ticket: string, added: string[]) => update((current) => withReposFrom(current, ticket, added, catalog)),
    removeTicket: (ticket: string) => update((current) => withoutReposFrom(current, ticket)),
    setSection: (section: SectionInfo | null) =>
      setChoice((current) => (current.selection === null ? { selection: null, section } : withSection(current, section, catalog))),
    fitSection: (section: SectionInfo) => update((current) => withExactRepos(current, section, catalog)),
    /** Every repo removed by hand. */
    clear: () => update((current) => current.selection.reduce((left, repo) => toggledRepo(left, repo, catalog), current)),
  };
}
