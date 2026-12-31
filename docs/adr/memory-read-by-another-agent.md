# The memory of a repo is read by another agent when its own refuses to

- **Date:** 2026-12-31
- **Status:** accepted

## Context

Each night, one model call per repo reads the day's conversations for the repo's memory. Since 2026-12-03, the first call without an answer stops the night, as when the network or the plan is out. Two things looked the same and were not: a repo with too much to read in time, and conversations that the agent's provider does not let its model read, for what they say. Codex refuses conversations about security work, for one. Nothing being recorded as read, it refused the same ones every night, and the repos after that one, in alphabetical order, were never read: on the Mac where it was found, six nights out of ten.

## Decision

**What an agent refuses to read, another reads** (decided with Justin 2026-12-31): Claude Code for Codex, Codex for Claude Code, on its own default model. The conversation then goes to that agent's provider, so the repo's memory setting is read again right before.

What follows from it:

- **Only while its plan leaves room**, as the take-up of older conversations paces itself: known to be signed in, half of a window of hours and four fifths of a window of days at most. An API key is billed by use: it is never asked.
- **An agent is never given again what it refused.** Until another can read it, it waits, a week at most (as long as a weekly limit lasts), then is given up. What was said later in the same conversation waits with it, then goes to the pass's agent, which meanwhile reads every other conversation.
- **Another agent that does not answer is left alone**: after two calls in a night's pass, one in the take-up. The pass's agent goes on.
- **One repo no longer stops the others.** The pass goes on after a refusal, and after a call without an answer until two repos in a row got none. The take-up, which follows it, still waits for another night when the pass's last call got no answer.

## Consequences

- The agents' process says that a request was refused (`REFUSED`), from the reason Codex and Claude Code give, never from their words.
- What each agent refused is recorded per repo: the part of a conversation, or a workspace's note. A whole request is recorded, since nothing says which of the conversations it held was refused; another agent reads them all.
- What two agents refuse, or what none could read within a week, is recorded as read, and the log says so. What it would have taught the memory is lost. The take-up does not count it as read by a model.
- A night makes at most three calls for a repo instead of one: its agent's, another's for what that one refuses, and another's for what waited. In the take-up, each counts against the night's calls.
- An agent known to be out (signed out, its plan unreadable) still stops the pass before any call.
