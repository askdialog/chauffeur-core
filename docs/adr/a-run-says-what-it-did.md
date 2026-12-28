# A run says what it did, and starts once the Mac is awake

- **Date:** 2026-12-28
- **Status:** accepted

## Context

An automation runs while nobody watches, and all Chauffeur said of a run was that its turn had ended. From 8 to 27 December 2026, 21 runs out of 88 did nothing, and 11 of these were told as finished. Of the seven that macOS's log still covered, five had started within five seconds of the Mac waking up for its own maintenance, and froze or failed. Others stopped fifteen minutes for a login nobody was there to make: 26 requests out of 37 had no answer. A daily review that could not start was tried again every minute, 412 times in a row, without a word in the app.

## Decision

Decided with Justin 2026-12-28, among what 1.0.0 needs:

- **A run says how it went**: done, in part or blocked, with a sentence for the user. One that says nothing is "Result not declared", never done. It reads the same everywhere: notifications, Automations, the Inbox, the CLI, the phone. Blocked, it waits for the user in the Inbox, with the reason and what to do about it.
- **A run starts by itself once the Mac is really awake** and its agent's service answers. Until then it waits, without a word. One the user starts does not wait.
- **A run whose agent never started is started again**, after 2, 10, then 30 minutes, then it is blocked. This is an exception to "the daemon never resumes on its own" ([0007](0007-resuming-chats-and-idle-sessions.md), 2026-10-25), for automations alone and for a run that could do nothing. Never one that changed something.
- **A run goes without a login that expired.** It does what needs none, says what it left out, and goes on with it once the user has logged in: once, and never after the next run. All the automations that wait for the same login ask for it once.
- **A daily review that cannot start** waits as long between its tries, then stops, and says so in the Inbox.

## Consequences

Chosen while building, unless said above:

- The daemon works out where a run stands, in one place (`routines/results.rs`), and sends it with the run (`RoutineRun::state`). The clients only word it (`app/src/lib/automations.ts`, shared with the phone). In order: it waits for an answer, works, is to be started again, is blocked, failed, is done or done in part, or did not say.
- Its agent says it with `finish_run`, as its last step; a change it proposes ([automations-propose](automations-propose.md)) says it too. Claude, about to end its turn without a word, is reminded once. Codex and Vibe have only the instruction every run is given: no message is sent to them for it.
- The runs of before this said nothing: they read "Result not declared" too, which is what is known of them.
- Done stays done. In part or blocked is said again after each turn, since the next one may change it. A turn that fails after "done" failed. What a run left at work, a command in the background or a chat it delegated to, still works for it.
- Blocked is always told, whatever the automation's notifications say, as a proposal is. The rest follows them ([routine-run-notifications](routine-run-notifications.md)).
- "Awake" compares the clock on the wall with one that stops while the Mac sleeps, from one look to the next, each minute: 60 seconds without a sleep. A daemon that has just started counts from then.
- Of the models it may fall back on ([routine-fallback-models](routine-fallback-models.md)), a run starts on the first whose service answers, when one does: it says "Claude's service does not answer".
- A service that never answered Chauffeur is not waited for: the agent may go through a proxy that Chauffeur does not know of.
- "Never started" is no thought, tool call or text from its model; a text that only repeats the failure is none. "Changed nothing" is the rule of [routine-fallback-models](routine-fallback-models.md).
- After its first start, a run gets up to three automatic retries for an agent that did not start. It can also resume once after the user logs in, even after the third retry. If no model was available, the scheduler retries the same occurrence before opening a chat. Once a chat exists, retries keep its conversation and model. A retry due at or after the next occurrence is skipped and the run is blocked. No run resumes automatically after the user writes in it, closes it or pauses its automation.
- Separately, when the user returns, an eligible failed turn can resume once under the same network recovery rules as any chat ([0007](0007-resuming-chats-and-idle-sessions.md)).
- An agent that says `done` of a run that went without a login is asked once whether no part of the work needed it. It may say so again: it is then done.
- A login made is no longer asked for, even while another one lacks. The run goes on once none does.
- In a run nobody follows, `chauffeur session ensure` answers at once that the user is not logged in. In one the user writes in, as in any other chat, it asks there and waits ([declared-sessions](declared-sessions.md)).
- A login made from Chauffeur has the runs that wait for it go on at once. One made elsewhere is looked for every ten minutes, while a run waits for it.
- That one request is told once, on the Mac even with the notifications of logins off, their default: that switch is for the requests of a chat, which someone reads. The phone keeps its own switch. The runs that follow do not tell of it again while the user has not logged in: an automation that runs every ten minutes would, all night.
- The agent that writes an automation is told to name the logins its runs need (`sessions`), which it never was.
- The tries of a daily review start afresh when another one is due, when the user asks for it, and when they turn the reviews off.
- Not done: a phone shows these runs as before, and does not offer the login, until its copy of these rules is refreshed.
