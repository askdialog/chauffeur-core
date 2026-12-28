# Editing a routine's schedule and run notifications

- **Date:** 2026-12-11
- **Status:** accepted; blocked runs always notify regardless of the routine's settings, once per missing login for runs waiting on it, by [a-run-says-what-it-did](a-run-says-what-it-did.md)

## Context

A routine can check for work every ten minutes and usually have nothing to report. Receiving an alert for each check makes it easy to miss the run that needs attention. Moving a daily review by an hour should also be possible directly from its Routine view.

## Decision

The Routine view lets the user edit its schedule and completion notifications. Saving creates a version of the same TOML file the refining chat and CLI edit. The view shows the next run of an active routine. An interval schedule can specify a positive `every_minutes` on its own. Missed intervals use the routine scheduler's existing catch-up and overlap rules.

Each routine can notify after every run (the existing default), or only when its run ends with the chat still open. In the latter mode, a separate choice can also notify when a run fails with its chat closed. Requests for input keep their existing attention behaviour.

## Consequences

The notification examples show how the selected rule treats an uneventful run that closed its chat and a run that left its chat open. Actual runs and saved versions are listed separately in the routine's history.
