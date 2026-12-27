# A delegated chat closes once it has answered, unless the user took part in it

- **Date:** 2026-11-17
- **Status:** accepted; what keeps one open changed on 2026-12-27, below

## Context

A delegated chat ([0047](0047-delegated-chats.md)) is a tab of its own, and stays one after its answer has reached its parent. Its answer is in the parent's `delegate` card already, so a finished task like "Feasibility study" leaves a tab that serves nothing, and with a few delegations the tab strip fills up. Some users follow their delegated chats and want them kept. Justin asked for the tabs to go away as a subagent does once it is done.

## Decision

Once a delegated chat's answer has been given to its parent (the `delegate` call's result, or the message sent once the parent's turn had ended), Chauffeur closes it, as the user's Close does: out of the tabs, its conversation kept, its agent session stopped, listed among the closed chats and reopened from there, with ⇧⌘T or from the parent's card. It stays open when the user took part in it: they wrote in it, it asked them a question or a permission, or they looked at it while it worked. It also stays open when its turn did not end with an answer (an error, an interrupt): that is where one reads why. Closing is Chauffeur's rule, not an instruction to the agent. Decided with Justin 2026-11-17.

## Consequences

- The daemon closes the chat; the agent is told nothing and does nothing. More work for the same delegated chat (`delegate` with `chat`) reopens it, as any message to a closed chat does.
- The daemon learns that the user looked at a delegated chat while it worked from the app: a new call, `chat.seen`, sent when the app shows a delegated chat that works or waits for the user.
- Which delegated chats the user took part in is kept in the daemon's memory: an answer is given within the daemon's run, and a daemon that stops loses the waiter that would close the chat anyway.
- No setting: the user who follows a delegated chat keeps it by looking at it.

## The agent's own commands, the background and restarts (2026-12-27)

Justin: "We use Codex for adversarial reviews, but its chats are not closed automatically, although keeping them no longer makes sense." In one workspace, 2 review chats of 15 had closed by themselves. Nine were started by the agent with `chauffeur chat`, because `delegate` held its turn until the answer: they had no parent. Four were delegated, then given more work with `chauffeur send`, which counted as the user writing. Asked by Justin 2026-12-27. The rules:

- **Delegating without waiting.** `delegate` takes `background: true`: the call returns at once, the agent goes on, and the answer comes to it as a new message, as when a call ends first ([delegated-chats-outlive-the-parents-turn](delegated-chats-outlive-the-parents-turn.md)). The parent's card shows it as it shows a call that waits.
- **An agent's commands on the chats of its workspace are its own doing.** `chauffeur chat` starts a chat it delegates; `chauffeur send` to one is not the user taking part; `chauffeur wait` or `status`, once it has returned the answer, closes it, with the exceptions of `delegate`. Nothing changes for the user's terminal, an agent of another workspace, a design chat, nor a delegated chat's own agent (one level only).
- **Looking no longer keeps.** A delegated chat on screen when it answers keeps its tab until the user looks at something else. Writing in it, what it asks the user, and opening it again keep it open, as does a turn that does not end with an answer.
- **A restart forgets nothing.** An answer still owed when the daemon or the agents' process stops comes as a message, once, when the chat, which resumes its turn, has answered. A chat left open though its parent has its answer closes when the daemon starts, those of earlier versions included.

What follows:

- The daemon closes the chat at once, wherever the user looks; the app keeps the tab of the one on screen. Nothing has to tell the daemon who looks at what: `chat.seen` is gone.
- With no tab chosen, the app showed the newest chat, hence each delegated chat as it started, which then counted as looked at. It now shows the newest that is not delegated.
- The daemon keeps two facts of a delegated chat in its database: whether the user took part in it, and whether its answer is owed, given, or not known to be either (one the agent asked for from its shell, until it reads it). For a chat from before, its log tells: a message that is no task its parent gave with `delegate` is taken for the user's, so one its parent's agent wrote to with `chauffeur send` stays open.
- A command tells the daemon which chat it runs in as it connects (`?chat=`, from `CHAUFFEUR_CHAT_ID`). The daemon believes it of an agent's process only, and for that chat's own workspace.
- An agent whose turn resumes is told which answers are still to come, lest it give those tasks again.
- An answer that comes once the user has closed the parent is not sent, which would open the parent again: the delegated chat stays open with it, for the user to read and to close.
- A chat has not answered while a message its turn left unread waits for the next one, whatever its agent (`turn_ended.waiting`).
- Chats an agent started with `chauffeur chat` before this have no parent: they are the user's to close.
