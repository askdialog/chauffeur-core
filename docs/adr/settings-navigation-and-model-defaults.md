# Settings navigation and task-specific model defaults

- **Date:** 2026-12-13
- **Status:** accepted; its navigation superseded by [settings-in-nine-pages](settings-in-nine-pages.md)

## Context

The settings sidebar grew to 23 destinations. Related controls such as the daily review schedule
and wake option were in separate groups. Reordering favorite shortcuts also changed the model
used for new work. A child workspace could start with an unavailable model.

## Decision

Decided with Justin on 2026-12-13. Group settings into Agents & models, Workspaces, Daily review,
Instructions, Preferences, Connections and About Chauffeur. Keep the sections as local tabs and
search across them. Group repository sources with repository defaults and wake with Daily review.

Models shows the effective choices for new chats, sub-workspaces, the CLI and daily reviews.
A model choice includes reasoning effort and Fast mode when supported. Favorites control shortcuts.
The first favorite remains the implicit chat default until a separate choice is saved. The app
preserves that implicit choice before editing favorites.

Extend [child model rules](child-workspace-model-rules.md) with a default for all parents and
optional ordered fallback choices for that default and each exception. An explicit choice wins,
then a specific parent model, then its agent, then the sub-workspace default. Only the matching
choice's alternatives apply.

## Consequences

Existing rules keep their enabled state and priority. The daemon checks availability once when
creating the first chat, using the catalog and the same plan and sign-in signals as delegation.
An unknown status alone does not disqualify a model. The chat explains any substitution.
If no candidate is available, the chat keeps the message and attachments and asks the user to
choose a model and resend. A running or failed turn never moves to a fallback.
