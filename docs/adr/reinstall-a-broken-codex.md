# Reinstall a Codex that no longer runs, beside the chat that could not start

- **Date:** 2026-12-13
- **Status:** accepted

## Context

An npm update of Codex, cut by a network loss, left Justin's Codex unable to run. npm first moves the old `codex` aside, then drops the platform binary it could not download (an optional dependency) and still ends well. Chats then failed with "could not start the agent: codex is not installed", and the "Update Codex" button could not help: it runs `codex update`, which needs a `codex` that runs. Fixing it took `npm install -g @openai/codex@latest` in a terminal; Justin asked for Chauffeur to offer the reinstall.

## Decision

Asked by Justin, decided with Justin 2026-12-13:

- A Codex chat whose agent could not start, when Codex is missing from the login shell's PATH or `codex --version` fails, shows a "Reinstall Codex" button beside the error (`notice`'s `remedy: reinstall_codex`); once reinstalled, the user resends the message.
- The daemon reinstalls only a Codex npm installed (npm's global folder, `npm root -g`, holds `@openai/codex`), with `npm install -g @openai/codex@latest` and the login shell's environment. Otherwise it says so and gives the command, for the user to reinstall Codex the way they installed it.
- A reinstall or an update that ends well but leaves a `codex` that does not run is a failure, said with what to run in a terminal.

## Consequences

- `codex.reinstall` runs in the background like `codex.update`, one at a time with it, followed through `codex.status`; once done, the same session renewal and catalog refresh apply.
- Homebrew and Codex's own installer are not reinstalled from Chauffeur: their user gets the command to run.
