# A shared design's link can aim at one screen or one page

- **Date:** 2026-12-04
- **Status:** accepted

## Context

A shared design's link always opened the whole canvas fitted, so a reviewer shown one screen (by its agent, in a chat or on Slack) had to look for it before commenting. Bastien asked for links that land on the screen in question. A link to a component inside a screen was considered and left out: its selector breaks whenever the agent rewrites the screen's HTML.

## Decision

Asked by Bastien, decided with Justin 2026-12-04: a shared design's link takes a query parameter, `?screen=<file>` (the screen's file, as `canvas.json` lists it) or `?page=<name>` (a canvas page, by its name); `screen` wins over `page`. The desktop reviewer page opens on that screen's page with the screen whole, centred and selected, or on that page fitted; the phone reviewer opens that screen, or the page's first screen. A screen or page no longer in the design opens the canvas as before, with a toast saying so (a gone screen falls back to its `page` when the link names one). The target survives signing in, by Google or by an e-mailed link. The app's canvas, once the design is shared, and the reviewer page have a **Copy link** button: the link to the one selected screen, else to the page shown. `chauffeur share <chat> --screen <file>` (or `--page <name>`) prints that link, and the design chat's system prompt tells its agent to give it with a screen it shows. Links to a component (an element inside a screen) are not supported.

## Consequences

- The parameter is in the query, not the fragment: the fragment carries the sign-in token (`#sign-in=`).
- A page is named by its name, which the agent may change; such a link then opens the canvas as before.
- A thread's link (`?thread=`) keeps priority over a screen's.
- The phone's native sign-in carries the screen but not the page; a page link opened there through the app lands on the first screen.
