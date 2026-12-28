# A conversation opens at its end on the phone

- **Date:** 2026-12-28
- **Status:** accepted

## Context

Reading years of tool output before answering a message can occupy a phone connection for minutes.

## Decision

Open the newest page and subscribe from its last event. Read older pages on demand.
The Mac supplies current activity and pending requests. Send tool previews and read the
original on expansion. Confirm unchanged large reads by their content digest.

## Consequences

The phone keeps pages in memory only. If a reconnect fills a page, start again with
that page. A Mac without tail pagination still serves history in forward order.
