# The phones' pairing page opens from the Chauffeur app only

- **Date:** 2026-12-30
- **Status:** accepted

## Context

A phone is added on a page that the Mac serves to itself, in a window of the app ([0023](0023-mobile-companion.md)). Trusting a phone is the user's alone (`remote.*`, the socket's callers in the SPEC), so the page that does it for them must answer them alone. Nothing a request says of itself, its host and its origin included, tells the app's window from another program of the Mac. From the security audit before 1.0.0.

## Decision

Decided 2026-12-30:

- **The page opens with a key**, that the app alone gets from the daemon (`mobile.pairing_key`), and the daemon from the host it runs. A key is 256 random bits, opens the page once, and lasts a minute.
- **Every other route needs what the page was given when it opened**, sent in a header. Never a cookie: one of 127.0.0.1 goes to every port of it, the servers agents run included.
- **Without a key, a small page** says, in English and French, to open it from Chauffeur. It holds nothing of the phones nor of a code.
- **The Mac says when a phone was added**, by its name.

## Consequences

- What a page was given ends with the host, and when the page is opened again: a window reloaded, or left open while the host restarted, shows the small page.
- The daemon shows a host its control token only while that host holds the page's port, and each host has its own: another program on that port is shown nothing.
- The script and the QR code are in the page itself, since the browser sends no header of ours for them. The page's policy names that script by its hash.
- A host started by hand (`bun run test:phone`, `bun run mobile:host`) prints the page's address with its key, and a new one each time the page is opened.
- Until it restarts, an app of an earlier version opens the small page.
