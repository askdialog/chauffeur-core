# What is imported from someone else brings no instructions for the agent

- **Date:** 2026-12-30
- **Status:** proposed, awaiting Justin

## Context

A design taken over from a colleague, a public Claude design and the notes of a shared workspace land in folders an agent works in or reads. Agents take some files there for instructions by their name alone: `CLAUDE.md`, `AGENTS.md` and their variants, and the settings of tools. A design is content: its author does not instruct the agent that goes on with it.

## Decision

For 1.0.0 (2026-12-30):

- **An import leaves out what an agent or a tool reads as its own configuration**: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, and everything hidden (`.mcp.json`, `.claude/`, `.codex/`, `.vibe/`, `.chauffeur/`, `.git`, `.env*`), at any depth and in any case.
- **It says how many files it left out**: in the design's new chat, in the preview of a public Claude design, and in the new workspace's log for a shared workspace, whose preview counts the notes it copies.
- One rule for the three imports, `crates/chauffeurd/src/imported.rs`.

## Consequences

- Nothing else changes: the import goes on, and the owner's share keeps its files.
- A design picked from one of the user's own chats is copied whole.
- An agent Chauffeur starts to support, or a new instruction file of one it supports, needs its file named there.
