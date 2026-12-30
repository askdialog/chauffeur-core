# The agents' browser opens the web only, and giving a page local files always asks

- **Date:** 2026-12-30
- **Status:** proposed, awaiting Justin

## Context

[shared-browser-for-agents](shared-browser-for-agents.md) allows the browser tools without a prompt but `browser_file_upload`, since it can send any local file to a site. The same goes for every tool that gives a page local files, and a browser for the web has no use for the address of a local file.

## Decision

For 1.0.0 (2026-12-30):

- **Every browser tool that gives a page local files asks as an upload does**: `browser_drop` goes through the same permission rules as `browser_file_upload`, for Claude, Codex and Vibe. Always allow holds for the tool it was given on. A design chat, which never asks, is left as it was.
- **The browser opens web addresses only**: http, https (a local server's included) and `about:blank`. A local file, one of the browser's own pages, a `data:` or a `javascript:` address is refused, with what to do instead. A tab a page leads elsewhere is emptied before a tool shows it.
- **A design chat also opens the files of its own folder**, its screens, by their `file://` addresses, as its instructions say. What a screen loads or links to is held to that folder too, links followed.

## Consequences

- An agent that wants to see a local page serves it over http, or reads the file with its own tools.
- Chrome already keeps a web page from going to a local file; the check on the tab is a second one. A design chat's screens are local pages: that chat's requests are looked at one by one, which turns Chrome's HTTP cache off for it.
