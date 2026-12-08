# HTML documents take passage comments in the app's reader

- **Date:** 2026-12-08
- **Status:** accepted

## Context

A chat's HTML document could be commented on only by reviewers of its share ([comments-on-shared-html](comments-on-shared-html.md)). Its owner, reading it beside the chat, could neither comment on a passage nor see the reviewers' threads, as they could on a markdown file in the Files tab. Justin asked to comment on an HTML document in Chauffeur.

## Decision

Asked and decided by Justin 2026-12-08: the document reader beside a chat takes comments on the passages of an HTML document under `.chauffeur/artifacts/`, as the Files tab does on a markdown file. A Comments button opens the column of its threads; a selection offers Comment; open passages are highlighted, a click on one shows its thread; replies, resolution, edits and "Send N new to" the chat follow a markdown file's comments. Threads are kept with the workspace's other file comments, so a share's reviewers and the owner see the same ones. An earlier version and PDFs take none.

## Consequences

- The daemon accepts `files.comment*` on an HTML file under `.chauffeur/artifacts/`. An HTML file its deck's `deck.json` does not list is a document: its comments are sent as a markdown file's, and the agent's answer stays in the chat instead of being posted in each thread, as a slide's is.
- The document stays sandboxed and served by the daemon. With `?passages=<channel>`, the daemon puts the passages script ahead of the document's own code (`crates/chauffeurd/src/html_passages.js`), and the share page puts in the same file, so the two readers find passages alike.
- The reader's zoom and fit keep working; a page in canvas mode (wider than the pane, or zoomed) moves on a drag, so a passage is best selected at the fit.
