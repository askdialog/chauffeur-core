import { useState } from "react";
import {
  chosenSection,
  draftSection,
  matchingSection,
  type SectionChoice,
  sectionMismatch,
  sectionName,
  sectionNameProblem,
  sectionNote,
  sectionReposNote,
} from "@/lib/newWorkspaceSection";
import { useApp } from "@/state/app";
import type { useWorkspaceRepoSelection } from "./useWorkspaceRepoSelection";

/** The creation dialog's Section row: the choice, what it does to the repos, and what holds Create. `initial` is a draft's. */
export function useSectionChoice(initial: SectionChoice | null, repoChoice: ReturnType<typeof useWorkspaceRepoSelection>) {
  const sections = useApp((s) => s.sections);
  const [picked, setPicked] = useState(() => draftSection(initial, sections));
  // The name of a new section while it is typed, and the choice that Cancel goes back to.
  const [naming, setNaming] = useState<{ name: string; before: SectionChoice | null } | null>(null);
  const repos = repoChoice.repos ?? [];
  const choose = (choice: SectionChoice | null) => {
    setNaming(null);
    setPicked(choice);
    repoChoice.setSection(chosenSection(choice, sections));
  };
  const typed = naming && sectionName(naming.name);
  const choice: SectionChoice | null = typed ? { kind: "new", name: typed } : picked;
  const section = chosenSection(choice, sections);
  const matching = matchingSection(sections, repoChoice.selection, repos);
  const refusedName = choice?.kind === "new" ? sectionNameProblem(choice.name, sections) : null;
  const mismatch = section && !repoChoice.pending ? sectionMismatch(section, repoChoice.selection, repos) : null;
  const problem: { reason: string; fix?: string } | null = refusedName ? { reason: refusedName } : mismatch;
  return {
    /** What creating the workspace now would do: a name typed counts, added or not. */
    choice,
    section,
    /** Where the workspace goes now, as the menu marks it: a section's id, `none` or `new`. */
    place: section?.id ?? (!choice || choice.kind === "section" ? (matching?.id ?? "none") : choice.kind),
    problem,
    note: naming || repoChoice.pending ? null : sectionNote(choice, sections, matching),
    reposNote: sectionReposNote(repoChoice, section),
    choose,
    pick: (id: string) => {
      const next = sections.find((s) => s.id === id);
      if (next) choose({ kind: "section", id, name: next.name });
    },
    fit: () => section && repoChoice.fitSection(section),
    naming: naming && {
      name: naming.name,
      ready: !!typed && !refusedName,
      type: (name: string) => setNaming({ ...naming, name }),
      add: () => choose(choice),
      cancel: () => choose(naming.before),
    },
    startNaming: () => {
      choose(null);
      setNaming({ name: picked?.kind === "new" ? picked.name : "", before: picked });
    },
  };
}
