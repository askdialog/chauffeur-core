# What an agent did not get goes with the next message, or on "Try again", never by itself

- **Date:** 2026-12-28
- **Status:** accepted

## Context

When an agent could not start, the message stayed on screen as if it had been sent. The next one went alone, and the agent answered that it had received only "?". It happened 31 times in two months; one afternoon the same question was sent six times. The same loss followed a stop of Chauffeur during a start, a message steering a turn when its agent died, and a turn that failed before it began. Other places asked the user to resend.

## Decision

A message the agent did not get stays in the chat and says so. "Try again", under the error, gives it exactly as it was, files included. If the user writes something else first, it goes before that message, in order, once. Chauffeur never sends it by itself (the rule of 2026-10-25), and never sends twice one the agent has: in doubt, it says so and leaves the choice to the user. The same after a restart, for the three agents, and from the phone. Decided with Justin 2026-12-28.

## Consequences

- The daemon records each message in its chat's row before it logs it, as in doubt before it asks for it to be given (`chats/undelivered.rs`), and forgets it once the session says that the agent has it. Only a refusal makes it "not received" again. `ChatInfo.undelivered` is what is left of them when none is on its way; `chat.retry` hands them over. It travels with a transferred workspace and shows in a fork.
- Each session says what becomes of every message: read, taken back, or not read. Claude Code announces the ones it takes in, and gives back those it still holds when its session stops; Codex has a message once it answers `turn/start` or `turn/steer`; Vibe has one once it is given, unless it turns it down or ends without a word.
- In doubt means that the agent's process, the sidecar or the daemon went, or stayed silent, between the two. It is rare, and goes again only with that message's own "Send again"; it lasts until the agent has the message, even once a later try is refused. A session that goes as it is handed a message is no longer replaced by another given the same one.
- Only what the user sends takes along what did not go. What Chauffeur tells an agent (a merge, a conflict, a delegated chat's answer), an automation's or a review's task and an agent's message to a chat it delegated go alone. A review whose agent had not started is asked its own task again, alone, and not once the user took it back: the day then goes without a review.
- A turn that does not start gives back what waits behind its message too, or that would be read first.
- The app names each message it sends, as the phone does (`client_id`): one that comes back to the composer because its answer was lost keeps its name until the user changes it, and goes once. The message has that name in its chat, which confirms it when the daemon stopped before it could.
- Chosen while building: a client that sends a message is answered by the chat, not by an error, when the agent could not start. Told of an error, the app put the text back in the composer, and it was sent again. The CLI says that the message is kept, and exits with 1.
- Chosen while building: a message sent again word for word goes once.
- Chosen while building: what a restart, or the network, cuts before the agent has the message is not resumed as a cut turn is. The agent used to be told to carry on with what it had never received.
- Chosen while building: a message the agent did not get offers "Cancel", as one it has not read yet does.
- An answer to an automation's proposal that does not reach its run is still taken back: the change waits again, and the old answer must not go with the next one.
- An agent given its chat's conversation as text, after a change of provider or in a fork, reads there the messages in doubt; the others come after it, as messages.
- What three decisions left to the user, to resend a message once Codex runs or offers its model ([codex-first-turn-model-catalog](codex-first-turn-model-catalog.md), [update-codex-from-chauffeur](update-codex-from-chauffeur.md), [reinstall-a-broken-codex](reinstall-a-broken-codex.md)), is now "Try again".
- Unknown for messages lost before this version: their chats do not mark them.
