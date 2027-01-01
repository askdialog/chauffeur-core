# The phone is quiet while the Mac is used

- **Date:** 2027-01-01
- **Status:** accepted

## Context

A question visible on the Mac also interrupts the user on their phone.
If the user walks away before answering, the agent still needs them.

## Decision

Approved by the product owner on 2027-01-01. Each phone stays quiet by default
while its owner has used the unlocked, awake Mac in the last two minutes.
Locking it, leaving it idle or putting it to sleep restores notifications.
Each phone can always notify instead. Older apps, Linux and an unreadable
presence keep notifications on.

At departure each phone hears once about outstanding questions, approvals
(including MCP confirmations on all phones), logins, blocked agents, automations
that could not start and due reminders. Answered or postponed items and past
ends of turns are skipped. The phone's category preferences still apply.

Each phone rings once per conversation for the requests open at departure
or arriving together while away. A new request rings again after ten seconds
or once the earlier requests have been answered. A reminder covers a pending
question only when sent. Opening the conversation alone leaves the question open.

## Consequences

The host checks presence only for pending deliveries. The Inbox keeps who
still needs to hear, separately from visible rows. Before sleep the daemon
gives the host up to five seconds to send. After waking, it retries failures
with increasing delays and checks presence again. As with [reminders](inbox.md),
a crash between delivery and its acknowledgement can repeat a notification.
