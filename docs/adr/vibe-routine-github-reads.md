# Routine GitHub pull request reads in Vibe

- **Date:** 2026-12-08
- **Status:** accepted

## Context

A Vibe exploration asked ten times to read the same pull request. Standard GitHub pull request reads are routine in Claude and Codex chats.

## Decision

Decided with Justin on 2026-12-08. Vibe runs routine GitHub pull request reads without a confirmation in Auto and in explorations. Chauffeur accepts literal calls to `gh pr view`, `gh pr diff` and `gh pr checks` with common read options. A leading literal `cd` may select the workspace or one of its managed repos.

## Consequences

Chauffeur checks the structured command arguments and applies its existing refusals first. The command can limit its output through `head` or `tail` reading only from the pipe. Commands with other shell operations, execution overrides, unrecognized options, or an explicit host other than GitHub go through the usual permission decision. Each automatic approval selects Vibe's one-time action. The sidecar tells Vibe to prefer direct pull request reads when opening or resuming an eligible session.
