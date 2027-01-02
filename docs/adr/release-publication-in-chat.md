# A publication appears in chat without waking the agent

- **Date:** 2027-01-02
- **Status:** accepted, complements [Agents told of releases](agents-told-of-releases.md)

## Context

A release can take minutes to deploy. Starting a turn at publication would cost a turn per workspace and invite the agent to check production too early.

## Decision

Asked by the product owner on 2027-01-02. Once GitHub reports a workflow run for the release without a conclusion, show one quiet line linking to the release in each eligible chat, including the parent's. Skip the publisher as for the final message. Leave unread status, notifications and workspace order alone.

## Consequences

The agent reads the publication time and the state then with the next message, like the output of a shell command. If that message announces the same release's outcome, the outcome alone suffices. The saved line survives restarts and a rerun adds none. When the first check already sees the outcome, only the usual final message is sent.
