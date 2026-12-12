# Automatically update the Codex CLI by default

- **Date:** 2026-12-12
- **Status:** accepted

## Context

An older Codex CLI can omit newly released models from its catalog.

## Decision

Chauffeur automatically updates the installed Codex CLI by default. Settings › Agents lets the user disable automatic updates.

## Consequences

The daemon checks at startup and hourly. An available update uses the same installer, session renewal and catalog refresh as a manual update.
