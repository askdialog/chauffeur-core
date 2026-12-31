# The memory of a repo is read by another agent when its own refuses to

- **Date:** 2026-12-31
- **Status:** accepted

## Context

Each night, one model call per repo reads the day's conversations for the repo's memory. Since 2026-12-03, the first call without an answer stops the night, as when the network or the plan is out. Two things looked the same and were not: a repo with too much to read in time, and conversations that the agent's provider does not let its model read, for what they say. Codex refuses conversations about security work, for one. Nothing being recorded as read, it refused the same ones every night, and the repos after that one, in alphabetical order, were never read: on the Mac where it was found, six nights out of ten.

## Decision

Decided with Justin 2026-12-31:

- **What an agent refuses to read, another reads**: Claude Code for Codex, Codex for Claude Code, on its own default model, when it is installed and signed in. The conversation then goes to that agent's provider.
- **One repo no longer stops the others.** The pass goes on after a refusal, and after a call without an answer until two repos in a row got none. The take-up of older conversations, which follows it, still waits for another night when the pass's last call got no answer.

## Consequences

- The agents' process says that a request was refused (`REFUSED`), from the reason Codex and Claude Code give, never from their words.
- What every agent refuses, or what no other agent can read now, is recorded as read, and the log says so: asked again, they would refuse again, on the user's plan. What those conversations would have taught the memory is lost.
- An agent known to be out (signed out, its plan unreadable) still stops the pass before any call.
