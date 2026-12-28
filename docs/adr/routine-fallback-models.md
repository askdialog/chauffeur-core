# The models an automation falls back on

- **Date:** 2026-12-27
- **Status:** accepted

## Context

An automation runs while nobody watches. When its model could take no more work, its plan's limit reached for instance, the run failed and waited for the user, while another agent's plan had room. Asked by Justin 2026-12-27: a model to fall back on when the first one does not work, or has no credit left.

## Decision

- An automation may have up to three models to fall back on, in order: `fallbacks` in its file, set under its model on its page.
- **As a run starts**, it takes the first of its models that is available. When that is not its own, its conversation and its line say which and why: "Used GPT-6.3 Astra: Claude's weekly limit is reached".
- **While it runs**, a run whose model can take no more work goes on with the next one by itself, once, if it changed nothing in the repos. If it did, it stops and offers "Run again with …".
- The daemon still never resumes a failed turn of a chat by itself ([0007](0007-resuming-chats-and-idle-sessions.md), 2026-10-25). Here the user chose the models in advance, for that very case: that is their agreement.

## Consequences

- A model can take no more work when its agent says so by a code: the plan's limit or credit used up, the login refused, the model not offered, the service failing after all of the agent's retries. A lost network is none of these: no other model would answer. Vibe has a code for its limit and its login only: its other failures stop the run.
- The run goes on in its own conversation, given to another agent as text ([0039](0039-changing-a-chats-provider.md)): one run, one line, never shown as failed in between.
- "Changed nothing" compares its workspace's worktrees, the local branches of its repos and the workspaces made under it with what they were as it started. What cannot be read counts as changed. A message sent or a ticket created is not seen: the next model is told to look before doing it again.
- Every workspace of a repo has the same local branches. One that moved is another's when a worktree outside the run's workspace is on it, was on it since the run started, or was there until it was archived since. One that nothing tells is the run's.
- A run never goes on by itself once the user wrote in its conversation, for at once or for later and even as the next model is chosen, nor while the change it proposes waits for an answer.
- A restart as the next model is chosen has it chosen again. A run that offers "Run again with …" waits for that click alone, which a restart does not lose: the user's return, which resumes other failed turns, does not put it back on its own model.
- With none of its models available, a run does not start and says why. A scheduled start now follows the bounded retries in [a-run-says-what-it-did](a-run-says-what-it-did.md). The user is told once, however many occurrences it lasts.
- Sub-workspaces' fallbacks ([settings-navigation-and-model-defaults](settings-navigation-and-model-defaults.md)) go through the same code, once, at their creation, as before. Their chat says it in the same words.
- Not done: other chats, and sending a stopped run on from the CLI or the phone.
