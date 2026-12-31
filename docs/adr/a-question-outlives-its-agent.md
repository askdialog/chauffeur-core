# A question stays open through a restart, and its answer starts the agent again

- **Date:** 2026-12-31
- **Status:** accepted; its form is Justin's to confirm

## Context

A chat whose agent waits for the user when Chauffeur restarts was not resumed ([0007](0007-resuming-chats-and-idle-sessions.md)): its question was closed, unanswered, and the chat asked for a message. The user had to find the question above, understand that it no longer took an answer, and write one that said what it was about. Every update of Chauffeur did it, and so did every restart of the Mac.

## Decision

"Have a question lost in a restart asked again" was listed to Justin among the points of 1.0.3 on 2026-12-31, and he let it through. Asking it again would have cost a turn while he was away, and put the same question twice in the chat. So the question is not lost: it stays open, where it was, for as long as it takes, and the answer starts the agent again. This form was chosen while building.

## Consequences

- A chat that waits on such a question needs input without having a session (`chats/kept_questions.rs`). It shows, counts and notifies as any open question does, and is answered from the app, the CLI, the phone or its parent workspace's agent. The chat says once why the answer will take a few seconds.
- The answer is a message of the user's: it quotes each question and gives its answer under it, so that it stands on its own, and says first that the user refused nothing. Claude Code, stopped while it waits for an answer, notes that the user rejected the question and that it must stop. Should the agent not start, the answer stays in the chat as any message it did not get ([messages-an-agent-did-not-get](messages-an-agent-did-not-get.md)).
- The app shows the answers on the question, and the message only when the agent did not get it, or when the question holds no answer (words said instead). A shared workspace's guests get neither.
- Whatever takes the chat out of its wait withdraws the question: a message, another of its questions answered, Stop, closing the chat, archiving its workspace. Esc ("answer in the chat") closes it and leaves the agent at rest until the user writes; a refusal that says something (`chauffeur respond … deny --message`) goes to the agent as an answer does.
- A start that a restart cuts is of a turn to come, even where the turn before was itself cut and never ended: the answer reads "not received" and waits for "Try again", rather than the old turn resume without it.
- What Chauffeur tells an agent by itself (a merge, a delegated chat's answer) would start it without the answer. It is in the chat at once, as a message the agent did not get, and goes right after the answer, or before whatever the user writes instead. The app says "goes with your answer". Recorded as any such message, it outlives another restart. An answer goes first among what an agent did not get, on "Try again" too.
- A permission, an MCP confirmation, a repository or a run command to add are still closed: each is for a call that went with the agent. Keeping the answer to a permission for the same call, asked again, is left for later.
- `resume_interrupted_turns = false` changes nothing here: the agent starts because the user answered.
