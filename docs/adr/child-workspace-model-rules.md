# Model rules for the first chat of a child workspace

- **Date:** 2026-12-04
- **Status:** accepted

## Context

A workspace can have several chats using different agents or models. Justin wants to choose which model handles work delegated by each of them to a child workspace.

## Decision

Decided with Justin on 2026-12-04. Users can enable rules mapping a parent agent, optionally with a specific model, to a child agent and model. An exact source model wins over an agent-wide rule. A literal id wins first, followed by the first rule whose model resolves to the same id in the parent agent's catalog. An explicit choice of child agent or model wins over both. With routing disabled, with no identifiable initiating chat, or without a matching rule, the existing choice applies.

## Consequences

The daemon resolves the initiating chat in the named parent at creation. Clients send its id in `workspace.create.parent_chat_id`. The CLI uses the calling chat's `CHAUFFEUR_CHAT_ID` for `new --parent`, or accepts `--parent-chat-id`. Clients can omit the field. A child created without a first message opens an idle chat when it has a rule or explicit choice, so opening the workspace preserves that choice. The daemon keeps the switch and rules together in the `child_models` settings section. Existing settings start with routing disabled and an empty rule list.
