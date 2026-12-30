# A page Chauffeur serves keeps its sandbox wherever it is opened, and opens its own folder only

- **Date:** 2026-12-30
- **Status:** proposed, awaiting Justin

## Context

A design's screens, a deck's slides and the workspace's HTML files are their author's code, who may be a colleague or someone whose design was imported. The app frames them sandboxed, but the same addresses are also opened outside its frames: by "Open in the browser", by the PNG and PDF exports and by a share's link preview. What a page may do must not depend on what opens it. The frame's sandbox does not say either which files a page may load from the listener it comes from.

## Decision

For 1.0.0 (2026-12-30):

- **The sandbox is the page's, not the frame's.** Everything the screens' listener serves carries `sandbox allow-scripts allow-forms` in its policy, as the share service does; the frames of the exports and of the downloaded deck carry the same `sandbox`.
- **A page's address opens its own folder.** The address holds a key made for one folder: a design's, a deliverable's (`.chauffeur/artifacts/<deliverable>/`), else the page's repo or the notes. It opens that folder's files and no others.
- **A page reads what lies in its own folder**, a design's or a deliverable's: its fonts, masks and modules load in every engine though its origin is opaque. The comments on it are not its to read. A page of a repo is shown with the files it loads, without reading them.

## Consequences

- Exports and link previews draw a page as before, its own files included, checked picture against picture. They no longer draw what a sandboxed page cannot have and the canvas never showed: another page in a nested frame, an SVG symbol taken from another file (`<use href="icons.svg#x">`), what a script keeps in `localStorage`.
- The canvas gains modules and masks from the design's own files, which it did not load before. Data a page fetches (`fetch("data.json")`) loads in Chrome, so in an export, and not in the app's WebKit, as before.
- Chrome prints a sandboxed frame from a process of its own, which loses its backgrounds: exports start Chrome with `IsolateSandboxedIframes` off.
- A new kind of page served from this listener needs a key of its own folder, never the listener's secret.
