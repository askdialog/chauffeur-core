# Keep a workspace's file shares when it is archived

- **Date:** 2026-12-03
- **Status:** accepted

## Context

Archiving a workspace stopped the shares of its files ([manage-outgoing-shares](manage-outgoing-shares.md)), while its designs stayed shared. A user who shared an HTML document produced in a chat, then archived the workspace, lost the link the reviewers had, without being told why. Justin asked that documents stay shared after archiving, as designs do.

## Decision

Archiving a workspace keeps the shares of its files: a note, a `.md` of a repo, an HTML or PDF document under `.chauffeur/artifacts` (decided with Justin 2026-12-03). Workspace shares still stop on archive. Explicit Stop sharing, or a file gone from a workspace that is not archived, still ends a file's share.

## Consequences

While the workspace is archived, its file shares hold the copy sent last: the daemon sends no change, since a repo's file and the files a markdown file links to are gone with the worktrees, and the daemon starting again does not take a file it no longer finds for a deleted one. A reviewer's comment on a note is kept in the archived notes' `comments.json`; one on a repo's file is not copied into the workspace while it is archived. Restoring the workspace resumes sending changes.

The Sharing page lists these shares as archived, where the owner can stop them.
