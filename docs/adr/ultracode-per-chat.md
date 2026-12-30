# Ultracode is a switch of each Claude chat, off by default

- **Date:** 2026-12-23
- **Status:** accepted

## Context

Claude Code has an ultracode setting: Claude plans multi-agent workflows on its own for each substantive task. It is not an effort level, so the model catalog does not list it and Chauffeur had no way to turn it on. It suits large work (audits of a whole repo, migrations, research to cross-check) and uses far more of the user's plan than an ordinary chat.

## Decision

Asked by Justin, decided with Justin 2026-12-23: the model picker has an Ultracode switch, beside Fast. It is off by default, belongs to one chat, and says that it uses far more. It combines with any effort level.

## Consequences

- The switch shows for Claude chats, in a chat's composer and in New workspace. It is disabled on the models without `xhigh` effort, which is Claude Code's own condition for ultracode.
- The phone has the same switch in both places: a paired phone may already choose the model and the effort. A Mac before 1.0 refuses it, and the phone says to update it.
- It is part of no favorite, default model, routine or sub-workspace rule. A delegated chat starts without it; a fork on the same agent keeps it.
- Changing the effort alone turns ultracode off in Claude Code: the sidecar sends both together.
- Where the user turned workflows off in Claude Code, the switch has no effect: the catalog does not say it.
- The `ultracode` keyword in a message is left for later. Claude Code honors it only in a message declared typed by a human, and the daemon does not tell those apart from the ones an agent sends through the CLI.
