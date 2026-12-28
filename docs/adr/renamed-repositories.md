# A repository renamed on GitHub is followed when its names are nobody else's here

- **Date:** 2026-12-27
- **Status:** accepted

## Context

A repository renamed on GitHub (`shop-api` to `shop-data`, say) kept its old name everywhere in Chauffeur, while GitHub listed the new one: the picker showed both, and picking the new one cloned the repository a second time. Yet GitHub still answers for the old name, and `git fetch` works with the old address. A first version followed every case, namesakes, forks and names taken over included: too much code at the heart of the repos for a rare event, with defects left in exactly those cases.

## Decision

Asked by Justin 2026-12-27. **A renaming is followed only when it is unambiguous: no other repository known here, whoever owns it, a fork included, has the old short name or the new one** (in GitHub's list, a clone, a `[repos.<name>]` table, a workspace, a section). Otherwise everything stays as it was. Once followed:

- The picker has one row for the repository, found by both names, with the clone already there: never a second one.
- Chauffeur shows the new name wherever it names the repository. Folders and branches do not move. Scripts and agents get `CHAUFFEUR_REPO_PATH_<REPO>` under both names.
- The old name keeps working in the settings, a routine's file, a ticket and the CLI, none of which is rewritten.
- GitHub is asked, in one question, when it lists the repos and before clones are made, never at start-up. Without an answer nothing changes.
- The `origin` of a clone Chauffeur made takes the new address, as GitHub advises. A clone of the user's stays as it is.
- The old name in GitHub's list again ends it: the name is the new repository's, with what the settings say under it. A clone is then whose its `origin` says, as for Git; one that does not say is of the name it is under.

## Consequences

- All of it is in `repos/renames.rs`. The names Chauffeur keeps (worktrees, sections, records of the memory, the reviews and the imports) change in one transaction, by name alone: without a namesake, a name says which repository it is. In JSON, only the fields that name a repository or a pull request change. The names people write are read as the current ones where they come in.
- A table with a repository's name in a `repo` column belongs in `TABLES`, there: a test fails otherwise.
- A worktree's `repo` no longer says its folder's name: a path is built from the worktree's `path`.
- Not followed, as before this decision: a repository given to another owner, one whose clone names no repository of GitHub, a project of GitLab.
- A script already running keeps the old name until it stops.
- A new repository under the old name is seen when GitHub lists it: until then the name still leads to the renamed one.
