# "Send now" moves the agent's work to the background instead of interrupting it

- **Date:** 2026-12-27
- **Status:** accepted

## Context

A message sent while an agent works steers its turn: the agent reads it once the calls under way end. Of 449 such messages over 30 days, 110 waited more than 20 s, mostly behind a command. "Send now" (2026-11-03) was the way out, at a price: it interrupted the turn and killed the command, so the agent dropped its work to answer. Justin felt that Claude Code's own terminal answers sooner. A message waits as long there, but its send-now key moves the running work to the background, and the same turn reads the message.

## Decision

"Send now" does in a Claude chat what Claude Code's terminal does: the command or the subagent its turn waits for moves to the background, where it runs to its end among the running tasks, and the turn goes on and reads the messages.

The turn is interrupted, as before, when nothing it waits for can move (the agent is only writing, or waits for an MCP tool, a web fetch, or the user's answer to a question or a permission request), or when the messages are still not read a few seconds later. Esc and Stop keep interrupting. So does "Send now" in a Codex chat, which reads a steer at once, and in a Vibe chat, which takes messages at its next prompt.

Decided with Justin 2026-12-27; it replaces the interruption of 2026-11-03.

## Consequences

- `chat.interrupt` and `session.interrupt` gain `send_now` instead of a method of their own: the phone and a workspace on another machine have it as they have the interruption, and a host older than the field interrupts, as it did.
- The sidecar follows the calls of the main conversation (`sidecar/src/agents/claude/turn-calls.ts`) and names each one to Claude Code. Asked to move everything, Claude Code says yes even when it moved nothing, and moves the commands of background subagents too.
- Claude Code moves a command only once it has registered its task, 3 to 7 seconds after the call: the sidecar waits for it, and interrupts 10 seconds after the first click, whatever the agent does by then. To check again when the SDK is updated, with which calls it moves (2.1.354 moves no MCP call).
- What became of a message is what Claude Code says of it (`command_lifecycle`: it has it, a turn took it in, it was taken back), announced for each one from 2.1.303 to 2.1.354. Nothing else proves it: a result counts no queued message with one about to run. So a message keeps its mark until it is announced read, a turn opens when Claude Code runs one and never ahead for the messages that wait, and a turn's end names those it leaves unread (`turn_ended.waiting`): a chat that left some has not answered, and its parent, or `wait`, waits for the turn that reads them.
- An interruption is for the turn it was asked in, by "Send now" or by Esc: Claude Code runs the waiting messages right after a turn, and an interruption that comes a moment late stops the turn that answers them. While a message waits, it is therefore asked for the oldest one (`sendQueuedNow`, which the SDK has and its types do not yet), and Claude Code ignores it once it has taken the message in. A plain one sent right after a reply's last word lost 50 messages of 60, this one none. Esc pressed before Claude Code runs the turn waits for it: sent sooner, it stopped nothing.
- "Send now" never interrupts a Claude Code that cannot do it for a message alone, or does not say whether it did: the message waits for the calls under way, as any other. Esc still interrupts. None of the versions tried, 2.1.303 to 2.1.354, is in that case.
- These rules hold in any order of a message, its taking back, "Send now", Esc and the end of a turn: `sidecar/test/message-orders.test.ts` draws hundreds of them.
- Waiting for a delegated chat is an MCP call too, but Chauffeur's own. "Send now" no longer being an interruption, the delegated chat works on, as [delegated-chats-outlive-the-parents-turn](delegated-chats-outlive-the-parents-turn.md) has it: the call returns, and the answer comes as a new message. A daemon that stops first ends the delegated chat's turn too: no answer is left to bring.
- What moved goes on after an interruption, as every background task does ([0013](0013-background-tasks-and-subagents.md)). Claude Code stops a command 30 minutes after it moved, and tells the agent.
- "Send now" does nothing once the agent has its results and is about to answer the message. Interrupted at that moment, the turn took the message with it, never answered. A message sent since is not in that answer: it keeps its mark, and what the answer calls next moves for it. Asked for as well, it cuts that answer, once begun, 10 seconds after its own click.
- Where one reply makes several calls that run one after the other, the next starts when the first moves, before the first has ended.
- "Send now" on a queued message does as much in one click: the message steers the turn, which reads it at once. A Codex turn is only steered, since it takes a steer in by itself.
- Left as they are: the comments of a design, a deck or a file wait for the end of the turn, and the phone marks an unread message without offering "Send now" yet.
