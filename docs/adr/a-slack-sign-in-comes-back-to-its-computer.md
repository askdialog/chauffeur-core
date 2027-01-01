# A Slack sign-in comes back to the computer that asked for it

- **Date:** 2026-12-31
- **Status:** accepted

## Context

Signing in to Slack from Chauffeur opens Slack's page in the browser; the service then gave the session to the Chauffeur that had asked. Nothing said that the browser and that Chauffeur were on the same computer, though a link can be opened anywhere.

## Decision

Asked by Justin 2026-12-31, from the security audit: once Slack said yes, the service sends the browser on to `http://127.0.0.1:<port>`, where the Chauffeur that asked waits for ten minutes, with a code that the session is given against. A sign-in finished on another computer connects nobody.

## Consequences

- The Slack service and Chauffeur both need the update. Chauffeur 1.0.3 also signs in through an older service; an older Chauffeur is told to update by the new one, on the page its browser ends on. Those signed in stay so.
- One address has 16 sign-ins under way at most, so that nobody's keep the others from theirs.
