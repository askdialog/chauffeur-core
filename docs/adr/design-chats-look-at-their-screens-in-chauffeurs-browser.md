# A design chat looks at its screens in Chauffeur's browser, whatever the setting

- **Date:** 2026-12-31
- **Status:** accepted

## Context

[agents-browser-opens-the-web-only](agents-browser-opens-the-web-only.md) holds a design chat's browser to its own folder. That is Chauffeur's browser, off by default: without it, a design chat started a Playwright server of its own, which has to be given every local file to open the screens.

## Decision

Asked by Justin 2026-12-31, from the security audit: a design chat checks its screens in Chauffeur's browser as soon as a Chrome is on the machine, whether "Browser for agents" is on or not. The setting stays what it was for the other chats.

## Consequences

- The tools keep their names (`headless-browser`): the design instructions do not change.
- Without a Chrome, the design chat keeps its own server, which needs one too to show anything.
